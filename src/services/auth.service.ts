import bcrypt from "bcryptjs";
import jwt, { type SignOptions } from "jsonwebtoken";
import { env } from "../config/env.js";
import { AppError } from "../errors/AppError.js";
import { randomToken, sha256, uuid } from "../lib/crypto.js";
import { sendMail } from "../lib/mailer.js";
import { prisma } from "../lib/prisma.js";
import { refreshTokenRepository } from "../repositories/refreshToken.repository.js";
import {
  accountRepository,
  userRepository,
  type UserRecord,
} from "../repositories/user.repository.js";
import type {
  ChangePasswordInput,
  RegisterInput,
  ResetPasswordInput,
  UserDtoT,
} from "../schemas/auth.schema.js";

export const BCRYPT_COST = 12;
const REFRESH_TTL_MS = env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000;
// Compared against when the email is unknown, so timing doesn't reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", BCRYPT_COST);

export type AccessPayload = { sub: string; role: string };
export type Session = {
  accessToken: string;
  refreshToken: string;
  user: UserDtoT;
};

export function toUserDto(u: UserRecord): UserDtoT {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    phone: u.phone,
    globalRole: u.globalRole,
    mustChangePassword: u.mustChangePassword,
    hasWorkerProfile: Boolean(u.workerProfile),
  };
}

function signAccess(u: UserRecord): string {
  const payload: AccessPayload = { sub: u.id, role: u.globalRole };
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_TTL as SignOptions["expiresIn"],
  });
}

async function issueRefresh(userId: string, familyId = uuid()) {
  const token = randomToken(48);
  const row = await refreshTokenRepository.create({
    userId,
    tokenHash: sha256(token),
    familyId,
    expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
  });
  return { token, row };
}

const RESET_TTL = "30m";
// Signed with the current password hash, so a link stops working once the password changes:
// single use without a token table.
const resetSecret = (u: UserRecord) => env.JWT_ACCESS_SECRET + u.passwordHash;
const invalidResetLink = () =>
  new AppError(
    400,
    "RESET_LINK_INVALID",
    "This reset link is invalid or has expired. Please request a new one.",
  );

function assertActive(u: UserRecord) {
  if (u.status === "SUSPENDED")
    throw new AppError(403, "ACCOUNT_SUSPENDED", "This account is suspended");
  if (u.status === "DELETED" || u.deletedAt)
    throw AppError.unauthenticated("Invalid credentials");
}

export const authService = {
  refreshTtlMs: REFRESH_TTL_MS,

  async register(input: RegisterInput): Promise<Session> {
    const existing = await userRepository.findByEmail(input.email);
    if (existing)
      throw AppError.conflict(
        "EMAIL_TAKEN",
        "An account with this email already exists",
      );
    const user = await userRepository.create({
      email: input.email,
      name: input.name,
      phone: input.phone ?? null,
      passwordHash: await bcrypt.hash(input.password, BCRYPT_COST),
      globalRole: input.role,
    });
    const { token } = await issueRefresh(user.id);
    return {
      accessToken: signAccess(user),
      refreshToken: token,
      user: toUserDto(user),
    };
  },

  /** Used by the passport-local strategy. Returns null on bad credentials. */
  async verifyCredentials(
    email: string,
    password: string,
  ): Promise<UserRecord | null> {
    const user = await userRepository.findByEmail(email.trim().toLowerCase());
    const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !ok) return null;
    assertActive(user);
    return user;
  },

  async createSession(userId: string): Promise<Session> {
    const user = await userRepository.update(userId, {
      lastLoginAt: new Date(),
    });
    const { token } = await issueRefresh(user.id);
    return {
      accessToken: signAccess(user),
      refreshToken: token,
      user: toUserDto(user),
    };
  },

  /** Rotates the refresh token. Reuse of a revoked token revokes the whole family. */
  async refresh(presented: string | undefined): Promise<Session> {
    if (!presented) throw AppError.unauthenticated("No refresh token");
    const row = await refreshTokenRepository.findByHash(sha256(presented));
    if (!row) throw AppError.unauthenticated("Invalid refresh token");
    if (row.revokedAt) {
      await refreshTokenRepository.revokeFamily(row.familyId);
      throw AppError.unauthenticated(
        "Refresh token reuse detected; please log in again",
      );
    }
    if (row.expiresAt.getTime() <= Date.now())
      throw AppError.unauthenticated("Refresh token expired");

    const user = await userRepository.findById(row.userId);
    if (!user) throw AppError.unauthenticated();
    assertActive(user);

    return prisma.$transaction(async (tx) => {
      const token = randomToken(48);
      const next = await refreshTokenRepository.create(
        {
          userId: user.id,
          tokenHash: sha256(token),
          familyId: row.familyId,
          expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
        },
        tx,
      );
      const revoked = await refreshTokenRepository.revoke(row.id, next.id, tx);
      if (revoked === 0) {
        // A concurrent refresh already used this token: treat as reuse.
        throw AppError.unauthenticated("Refresh token already used");
      }
      return {
        accessToken: signAccess(user),
        refreshToken: token,
        user: toUserDto(user),
      };
    });
  },

  async logout(presented: string | undefined): Promise<void> {
    if (!presented) return;
    const row = await refreshTokenRepository.findByHash(sha256(presented));
    if (row) await refreshTokenRepository.revokeFamily(row.familyId);
  },

  async me(userId: string): Promise<UserDtoT> {
    const user = await userRepository.findById(userId);
    if (!user) throw AppError.unauthenticated();
    return toUserDto(user);
  },

  async changePassword(
    userId: string,
    input: ChangePasswordInput,
  ): Promise<Session> {
    const user = await userRepository.findById(userId);
    if (!user) throw AppError.unauthenticated();
    const ok = await bcrypt.compare(input.currentPassword, user.passwordHash);
    if (!ok)
      throw AppError.validation([
        { path: "currentPassword", message: "Current password is incorrect" },
      ]);
    const updated = await prisma.$transaction(async (tx) => {
      await refreshTokenRepository.revokeAllForUser(user.id, tx);
      return userRepository.update(
        user.id,
        {
          passwordHash: await bcrypt.hash(input.newPassword, BCRYPT_COST),
          mustChangePassword: false,
        },
        tx,
      );
    });
    const { token } = await issueRefresh(updated.id);
    return {
      accessToken: signAccess(updated),
      refreshToken: token,
      user: toUserDto(updated),
    };
  },

  /** Emails a 30-minute reset link. Silent for unknown emails so it doesn't reveal who has an account. */
  async forgotPassword(email: string): Promise<void> {
    const user = await userRepository.findByEmail(email);
    if (!user || user.status !== "ACTIVE" || user.deletedAt) return;
    const token = jwt.sign(
      { sub: user.id, purpose: "reset" },
      resetSecret(user),
      {
        expiresIn: RESET_TTL,
      },
    );
    // Not awaited: the reply takes the same time whether or not the email exists.
    void sendMail({
      to: user.email,
      subject: "Reset your FixFlow password",
      text: `Hi ${user.name},\n\nSomeone asked to reset your FixFlow password. Choose a new one here:\n${env.APP_URL}/reset-password?token=${token}\n\nThis link expires in 30 minutes and works once. If you didn't ask for this, ignore this email; your password stays the same.`,
    });
  },

  /** Sets a new password from a reset link and signs out every session. */
  async resetPassword(input: ResetPasswordInput): Promise<void> {
    const sub = (jwt.decode(input.token) as { sub?: unknown } | null)?.sub;
    const user =
      typeof sub === "string" ? await userRepository.findById(sub) : null;
    if (!user) throw invalidResetLink();
    try {
      const payload = jwt.verify(input.token, resetSecret(user)) as {
        purpose?: string;
      };
      if (payload.purpose !== "reset") throw invalidResetLink();
    } catch {
      throw invalidResetLink();
    }
    assertActive(user);
    await prisma.$transaction(async (tx) => {
      await refreshTokenRepository.revokeAllForUser(user.id, tx);
      await userRepository.update(
        user.id,
        {
          passwordHash: await bcrypt.hash(input.password, BCRYPT_COST),
          mustChangePassword: false,
        },
        tx,
      );
    });
  },

  /** Self-service account deletion (requirements.md §15): password re-check, no open obligations, anonymise. */
  async deleteAccount(userId: string, password: string) {
    const user = await userRepository.findById(userId);
    if (!user) throw AppError.unauthenticated();
    if (user.globalRole === "SUPERADMIN")
      throw AppError.forbidden("The superadmin account cannot be deleted");
    if (!(await bcrypt.compare(password, user.passwordHash)))
      throw AppError.validation([
        { path: "password", message: "Password is incorrect" },
      ]);
    const o = await accountRepository.openObligations(userId);
    if (o.requests || o.jobs || o.unpaid)
      throw AppError.conflict(
        "ACCOUNT_HAS_OPEN_ITEMS",
        `Finish or cancel open items first (requests: ${o.requests}, jobs: ${o.jobs}, unpaid invoices: ${o.unpaid})`,
      );
    await prisma.$transaction((tx) => accountRepository.anonymise(userId, tx));
  },

  /** For passport-jwt: loads the current user for a verified token. */
  async userForToken(userId: string): Promise<Express.User | null> {
    const u = await userRepository.findById(userId);
    if (!u || u.status !== "ACTIVE" || u.deletedAt) return null;
    return {
      id: u.id,
      email: u.email,
      name: u.name,
      globalRole: u.globalRole,
      mustChangePassword: u.mustChangePassword,
    };
  },
};
