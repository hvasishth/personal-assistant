// Admin-user management for the inspector.
//
//   npm run admin -- <command> [flags]
//
// Commands:
//   create  --email <e> [--password <p>]   create an admin (or promote + reset
//                                           an existing user's password)
//   promote --email <e>                     make an existing user an admin
//   demote  --email <e>                     remove an existing user's admin flag
//   list                                    list admin emails
//
// Password: pass --password, or set ADMIN_PASSWORD, or you'll be prompted (so it
// stays out of your shell history). Only admins can sign in to /admin.

import { createInterface } from "node:readline/promises";
import { loadConfig } from "../config";
import { createPool } from "../db";
import { hashPassword } from "../auth/password";
import { upsertAdminUser, setUserAdmin, listAdmins } from "../db/users";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const v = args[i + 1];
  return v && !v.startsWith("--") ? v : undefined;
}

async function readPassword(): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question("password: ")).trim();
  } finally {
    rl.close();
  }
}

const MIN_PASSWORD_LEN = 8;

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const pool = createPool(loadConfig().databaseUrl);
  try {
    switch (command) {
      case "create": {
        const email = flag(args, "email")?.trim().toLowerCase();
        if (!email || !email.includes("@")) {
          console.error("create needs --email <valid email>");
          process.exitCode = 1;
          return;
        }
        const password = flag(args, "password") ?? process.env.ADMIN_PASSWORD ?? (await readPassword());
        if (password.length < MIN_PASSWORD_LEN) {
          console.error(`password must be at least ${MIN_PASSWORD_LEN} characters`);
          process.exitCode = 1;
          return;
        }
        const user = await upsertAdminUser(pool, email, await hashPassword(password));
        console.log(`admin ready: ${user.email} (id ${user.id})`);
        break;
      }
      case "promote":
      case "demote": {
        const email = flag(args, "email")?.trim().toLowerCase();
        if (!email) {
          console.error(`${command} needs --email <email>`);
          process.exitCode = 1;
          return;
        }
        const ok = await setUserAdmin(pool, email, command === "promote");
        if (!ok) {
          console.error(`no user with email ${email} (they must sign up first)`);
          process.exitCode = 1;
          return;
        }
        console.log(`${email} is ${command === "promote" ? "now an admin" : "no longer an admin"}`);
        break;
      }
      case "list": {
        const admins = await listAdmins(pool);
        console.log(admins.length ? admins.join("\n") : "(no admins yet)");
        break;
      }
      default:
        console.log(
          [
            "admin <command> [flags]",
            "",
            "  create  --email <e> [--password <p>]   create/promote an admin (resets password)",
            "  promote --email <e>                     make an existing user an admin",
            "  demote  --email <e>                     remove admin",
            "  list                                    list admin emails",
          ].join("\n"),
        );
        if (command && command !== "help") process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
