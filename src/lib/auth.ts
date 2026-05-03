/**
 * Mock auth — every request returns the same user. To be replaced with
 * Keycloak-issued session validation in a follow-up. The shape of `User`
 * here is what the rest of the app code depends on.
 */

import "server-only";
import { query } from "./db";

export interface User {
  id: string;
  email: string;
  name: string | null;
}

function mockUser(): User {
  return {
    id: process.env.MOCK_USER_ID ?? "mock-user-001",
    email: process.env.MOCK_USER_EMAIL ?? "puneet@openg2p.org",
    name: process.env.MOCK_USER_NAME ?? "Puneet (mock)",
  };
}

/**
 * Returns the current request's user. Side effect: ensures a row in `users`
 * exists for the mock user so foreign-key references work.
 */
export async function currentUser(): Promise<User> {
  const u = mockUser();
  await query(
    `INSERT INTO users (id, email, name)
     VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, name = EXCLUDED.name`,
    [u.id, u.email, u.name],
  );
  return u;
}
