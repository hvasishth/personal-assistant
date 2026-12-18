// Dev admin inspector routes. Mounted ONLY when config.adminEnabled
// (ADVISOR_ADMIN=1) — see app.ts. These are cross-user and NOT behind
// requireAuth, so the env flag is the only gate; never enable in production.
//   GET /admin                      -> the inspector page (static HTML)
//   GET /api/admin/users            -> all users + per-user counts
//   GET /api/admin/facts?userId=…   -> a user's facts (q, limit, offset)
//   GET /api/admin/turns?userId=…   -> a user's turns (q, surface, limit, offset)
//   GET /api/admin/conversations?userId=… -> a user's conversations

import { Router, type Request, type Response } from "express";
import { fileURLToPath } from "node:url";
import type { Pool } from "../db";
import {
  adminListUsers,
  adminListFacts,
  adminListTurns,
  adminListConversations,
  adminTurnSurfaces,
} from "../db/admin";

const PAGE_PATH = fileURLToPath(new URL("../admin/page.html", import.meta.url));

function intParam(value: unknown, fallback: number, max: number): number {
  const n = typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Math.floor(n), max);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function adminPageHandler(_req: Request, res: Response): void {
  res.sendFile(PAGE_PATH);
}

export function makeAdminRouter(pool: Pool): Router {
  const router = Router();

  // Reached only through requireAdmin, so a 200 here means "you are an admin".
  // The page calls this on load to decide between the login form and the tables.
  router.get("/me", (req: Request, res: Response) => {
    res.json({ email: req.userEmail });
  });

  router.get("/users", async (_req, res) => {
    res.json({ users: await adminListUsers(pool) });
  });

  router.get("/facts", async (req: Request, res: Response) => {
    const userId = str(req.query.userId);
    if (!userId) {
      res.status(400).json({ error: "userId required" });
      return;
    }
    const limit = intParam(req.query.limit, 50, 500);
    const offset = intParam(req.query.offset, 0, 1_000_000);
    const page = await adminListFacts(pool, userId, { q: str(req.query.q), limit, offset });
    res.json({ ...page, limit, offset });
  });

  router.get("/turns", async (req: Request, res: Response) => {
    const userId = str(req.query.userId);
    if (!userId) {
      res.status(400).json({ error: "userId required" });
      return;
    }
    const limit = intParam(req.query.limit, 50, 500);
    const offset = intParam(req.query.offset, 0, 1_000_000);
    const [page, surfaces] = await Promise.all([
      adminListTurns(pool, userId, {
        q: str(req.query.q),
        surface: str(req.query.surface),
        limit,
        offset,
      }),
      adminTurnSurfaces(pool, userId),
    ]);
    res.json({ ...page, surfaces, limit, offset });
  });

  router.get("/conversations", async (req: Request, res: Response) => {
    const userId = str(req.query.userId);
    if (!userId) {
      res.status(400).json({ error: "userId required" });
      return;
    }
    res.json({ conversations: await adminListConversations(pool, userId) });
  });

  return router;
}
