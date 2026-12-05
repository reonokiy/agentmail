import { Hono } from "hono";
import { withMcp } from "../mcp/index.ts";
import { api } from "./api";
import { requireWebAccess } from "./api/access.ts";
import { receiveEmail } from "./email/receive";

const app = new Hono<{ Bindings: Env }>();
app.use("/api/*", requireWebAccess);
app.route("/api", api);

export default {
  fetch: withMcp(app),
  email: receiveEmail,
} satisfies ExportedHandler<Env>;
