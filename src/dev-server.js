import { getServerApp } from "./server-app.js";

const port = Number(process.env.PORT || 3002);
const app = await getServerApp();

app.listen(port, () => {
  console.log(`PizzaHub API listening on http://localhost:${port}`);
});
