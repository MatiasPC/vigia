import { Hono } from "hono";
import type { AppEnv } from "./env";
import { handleError, handleNotFound } from "./http/errors";
import { projectRoutes } from "./routes/projects";
import { publicRoutes } from "./routes/public";

const app = new Hono<AppEnv>();

app.route("/", publicRoutes);
app.route("/api/v1/projects", projectRoutes);
app.onError(handleError);
app.notFound(handleNotFound);

export default app;
