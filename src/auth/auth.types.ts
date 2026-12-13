import type { Request } from 'express';
import type { Permission } from '../common/permissions';
import type { Role } from '../database/database.types';

/** Claims inside the short-lived access JWT. */
export interface AccessTokenClaims {
  sub: string; // user id
  org: string; // organization id
  role: Role;
  loc: string | null; // default location id
  sid: string; // auth session id
}

/** The verified caller, attached to the request by JwtAuthGuard. */
export interface AuthContext {
  userId: string;
  organizationId: string;
  /** The role's type (owner, manager, cashier, driver or custom). Decisions use `permissions`. */
  role: Role;
  roleId: string;
  permissions: ReadonlySet<Permission>;
  locationId: string | null;
  sessionId: string;
}

export interface AuthenticatedRequest extends Request {
  auth?: AuthContext;
}

export interface AuthUserView {
  id: string;
  fullName: string;
  role: Role;
  organizationId: string;
  defaultLocationId: string | null;
}

export interface AuthTokens {
  accessToken: string;
  accessTokenExpiresIn: number;
  refreshToken: string;
  refreshTokenExpiresAt: string;
  user: AuthUserView;
}

/** One signed-in device, for "Where I'm signed in". */
export interface DeviceSession {
  id: string;
  kind: 'password' | 'pin';
  /** The app or browser description, when known. */
  device: string | null;
  signedInAt: Date;
  lastActiveAt: Date;
  /** The device making this request. */
  current: boolean;
}
