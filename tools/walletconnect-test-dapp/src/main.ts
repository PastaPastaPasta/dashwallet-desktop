import SignClient from "@walletconnect/sign-client";
import QRCode from "qrcode";
import { buildTestnetAppConnectRequest } from "./appConnect";

type SessionStruct = ReturnType<SignClient["session"]["getAll"]>[number];

const DASHEVO_TESTNET = "dashevo:dash-testnet-51";
const BIP122_TESTNET = "bip122:00000bafbc94add76cb75e2ec9289483";

const projectId = (import.meta.env.VITE_WC_PROJECT_ID ?? "").trim();
const dappOrigin = (
  (import.meta.env.VITE_WC_DAPP_URL ?? "").trim() || window.location.origin
).replace(/\/+$/, "");
const root = document.getElementById("app")!;

let client: SignClient | null = null;
let session: SessionStruct | null = null;
let pairingUri = "";
let appConnectSecretKey: Uint8Array | null = null;
const logs: string[] = [];

function appendLog(line: string) {
  logs.unshift(`[${new Date().toISOString()}] ${line}`);
  render();
}

async function ensureClient(): Promise<SignClient> {
  if (client) return client;
  client = await SignClient.init({
    projectId,
    metadata: {
      name: "DashPay WC Test Dapp",
      description: "Testnet Sign v2 dapp for DashPay Desktop",
      url: dappOrigin,
      icons: [],
    },
  });
  client.on("session_delete", ({ topic }) => {
    if (session?.topic === topic) {
      session = null;
      appendLog(`Session deleted by wallet: ${topic}`);
    }
  });
  const existing = client.session.getAll();
  if (existing.length > 0) {
    session = existing[existing.length - 1];
  }
  return client;
}

async function connect() {
  try {
    const signClient = await ensureClient();
    const { uri, approval } = await signClient.connect({
      requiredNamespaces: {
        dashevo: {
          chains: [DASHEVO_TESTNET],
          methods: ["dashevo_getIdentities", "dashevo_appConnect"],
          events: [],
        },
      },
      optionalNamespaces: {
        bip122: {
          chains: [BIP122_TESTNET],
          methods: [],
          events: [],
        },
      },
    });
    if (uri) {
      pairingUri = uri;
      appendLog("Pairing URI ready. Paste it in DashPay Desktop.");
      render();
    }
    session = await approval();
    pairingUri = "";
    appendLog(`Session settled: ${session.topic}`);
  } catch (err) {
    appendLog(`Connect failed: ${String(err)}`);
  }
}

async function callGetIdentities() {
  if (!client || !session) return;
  try {
    const result = await client.request({
      topic: session.topic,
      chainId: DASHEVO_TESTNET,
      request: {
        method: "dashevo_getIdentities",
        params: [],
      },
    });
    appendLog(`dashevo_getIdentities => ${JSON.stringify(result, null, 2)}`);
  } catch (err) {
    appendLog(`dashevo_getIdentities error: ${JSON.stringify(err)}`);
  }
}

async function callAppConnect() {
  if (!client || !session) return;
  try {
    const request = buildTestnetAppConnectRequest(
      "DashPay WC Test Dapp",
      `${dappOrigin}/connect`,
    );
    appConnectSecretKey = request.appEphemeralSecretKey;
    const uri = request.uri;
    appendLog(`Sending dashevo_appConnect (${uri.slice(0, 48)}…)`);
    const result = await client.request({
      topic: session.topic,
      chainId: DASHEVO_TESTNET,
      request: {
        method: "dashevo_appConnect",
        params: { uri },
      },
    });
    appendLog(`dashevo_appConnect => ${JSON.stringify(result, null, 2)}`);
  } catch (err) {
    appendLog(`dashevo_appConnect error: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
  }
}

async function disconnect() {
  if (!client || !session) return;
  const topic = session.topic;
  try {
    await client.disconnect({
      topic,
      reason: { code: 6000, message: "User disconnected." },
    });
    session = null;
    appendLog(`Disconnected ${topic}`);
  } catch (err) {
    appendLog(`Disconnect error: ${String(err)}`);
  }
}

function render() {
  root.replaceChildren();

  if (!projectId) {
    const warn = document.createElement("div");
    warn.className = "card warn";
    warn.textContent =
      "Set VITE_WC_PROJECT_ID in .env (see .env.example) to connect to the WalletConnect relay.";
    root.appendChild(warn);
    return;
  }

  const controls = document.createElement("div");
  controls.className = "card row";

  const btnConnect = document.createElement("button");
  btnConnect.textContent = session ? "Reconnect" : "Pair with DashPay Desktop";
  btnConnect.onclick = () => void connect();
  controls.appendChild(btnConnect);

  const btnIds = document.createElement("button");
  btnIds.textContent = "dashevo_getIdentities";
  btnIds.disabled = !session;
  btnIds.onclick = () => void callGetIdentities();
  controls.appendChild(btnIds);

  const btnAppConnect = document.createElement("button");
  btnAppConnect.textContent = "dashevo_appConnect";
  btnAppConnect.disabled = !session;
  btnAppConnect.onclick = () => void callAppConnect();
  controls.appendChild(btnAppConnect);

  const btnDisc = document.createElement("button");
  btnDisc.textContent = "Disconnect";
  btnDisc.disabled = !session;
  btnDisc.onclick = () => void disconnect();
  controls.appendChild(btnDisc);

  root.appendChild(controls);

  if (pairingUri) {
    const pairCard = document.createElement("div");
    pairCard.className = "card";
    const h = document.createElement("h2");
    h.textContent = "Pairing URI";
    const area = document.createElement("textarea");
    area.rows = 3;
    area.readOnly = true;
    area.value = pairingUri;
    const copy = document.createElement("button");
    copy.textContent = "Copy URI";
    copy.onclick = () => void navigator.clipboard.writeText(pairingUri);
    const canvas = document.createElement("canvas");
    void QRCode.toCanvas(canvas, pairingUri, { width: 220, margin: 2 });
    pairCard.append(h, area, copy, canvas);
    root.appendChild(pairCard);
  }

  if (session) {
    const sessCard = document.createElement("div");
    sessCard.className = "card";
    const h = document.createElement("h2");
    h.textContent = "Active Session";
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(
      {
        topic: session.topic,
        peer: session.peer.metadata.name,
        namespaces: session.namespaces,
      },
      null,
      2,
    );
    sessCard.append(h, pre);
    root.appendChild(sessCard);
  }

  const logCard = document.createElement("div");
  logCard.className = "card";
  const lh = document.createElement("h2");
  lh.textContent = "Log";
  const pre = document.createElement("pre");
  pre.textContent = logs.join("\n") || "Ready.";
  logCard.append(lh, pre);
  root.appendChild(logCard);
}

render();
