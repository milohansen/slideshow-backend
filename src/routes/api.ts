import { Hono } from "hono";
import adminRoutes from "./admin.ts";
import deviceRoutes from "./devices.ts";
import { photoPainterRoutes } from "./photopainter.ts";
import processingRoutes from "./processing.ts";

const api = new Hono();

// Device API routes (public for now - devices authenticate via device ID)
api.route("/devices", deviceRoutes);
api.route("/photopainter", photoPainterRoutes(process.env.PHOTOPAINTER_CONFIG));

// Admin routes
api.route("/admin", adminRoutes);

api.route("/processing", processingRoutes);

export default api;
