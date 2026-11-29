import express from "express";
import { getServerApp } from "./server-app.js";

const app = express();
const api = await getServerApp();

app.get("/", (req, res) => {
  res.json({ status: "ok", service: "PizzaHub API" });
});
app.use(api);

export default app;
