import { MongoClient } from "mongodb";
import { createApp } from "./create-app.js";
import { createAuth } from "./better-auth.js";
import { createStore } from "./store.js";

let appPromise;

async function initializeApp() {
  const mongoUri = process.env.MONGODB_URI?.trim();
  if (!mongoUri && process.env.VERCEL) {
    throw new Error("MONGODB_URI must be configured for the Vercel deployment");
  }

  let store;
  let auth;
  if (mongoUri) {
    const client = new MongoClient(mongoUri);
    await client.connect();
    const database = client.db();
    store = await createStore(database);
    auth = createAuth({ database, client });
  } else {
    store = await createStore();
    console.warn("MONGODB_URI is unset; using the local JSON store. Better Auth and Google sign-in are disabled.");
  }

  return createApp({ store, auth });
}

export function getServerApp() {
  if (!appPromise) {
    appPromise = initializeApp().catch((error) => {
      appPromise = undefined;
      throw error;
    });
  }
  return appPromise;
}
