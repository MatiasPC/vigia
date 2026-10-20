import { Hono } from "hono";
import type { AppEnv } from "./env";
import { handleError, handleNotFound } from "./http/errors";
import { publicRoutes } from "./routes/public";

const app = new Hono<AppEnv>();

app.route("/", publicRoutes);
app.onError(handleError);
app.notFound(handleNotFound);

export default app;
