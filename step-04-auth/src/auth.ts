import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { D1Dialect } from "kysely-d1";

export function getAuth(db?: any) {
  return betterAuth({
    database: db ? {
      dialect: new D1Dialect({ database: db }),
      type: "sqlite",
    } : {
      provider: "sqlite",
    },
    plugins: [
      organization(),
    ],
  });
}
