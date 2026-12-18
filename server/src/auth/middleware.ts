// requireAuth middleware.
//
// Reads the session token from the httpOnly cookie, looks up the (unexpired)
// session, and attaches the user to the request. Routes mounted behind it can
// trust `req.userId` / `req.userEmail`.

import type { Request, Response, NextFunction } from "express";
import type { Pool } from "../db";
import { findSessionUser } from "../db/users";
import { readSessionCookie } from "./cookie";

// Augment Express's Request so the attached user is typed, not `any`.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      userId?: string;
      userEmail?: string;
    }
  }
}

export function makeRequireAuth(pool: Pool) {
  return async function requireAuth(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const token = readSessionCookie(req);
    if (!token) {
      res.status(401).json({ error: "not authenticated" });
      return;
    }

    const session = await findSessionUser(pool, token);
    if (!session) {
      res.status(401).json({ error: "invalid or expired session" });
      return;
    }

    req.userId = session.user_id;
    req.userEmail = session.email;
    next();
  };
}

// Like requireAuth, but also requires the session's user to be an admin. Gates
// the admin inspector (/api/admin): 401 when not signed in, 403 when signed in
// as a non-admin. A normal signup is never an admin — mint one via the admin CLI.
export function makeRequireAdmin(pool: Pool) {
  return async function requireAdmin(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const token = readSessionCookie(req);
    if (!token) {
      res.status(401).json({ error: "not authenticated" });
      return;
    }

    const session = await findSessionUser(pool, token);
    if (!session) {
      res.status(401).json({ error: "invalid or expired session" });
      return;
    }
    if (!session.is_admin) {
      res.status(403).json({ error: "admin access required" });
      return;
    }

    req.userId = session.user_id;
    req.userEmail = session.email;
    next();
  };
}
