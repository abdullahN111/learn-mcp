import { betterAuth } from "better-auth";

export function getAuth(db?: any) {
  return betterAuth({
    database: db || {
      provider: "sqlite",
    },
  });
}
