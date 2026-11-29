import { getServerApp } from "../src/server-app.js";

export default async function handler(req, res) {
  const app = await getServerApp();
  return app(req, res);
}
