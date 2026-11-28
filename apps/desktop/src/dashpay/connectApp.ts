import type { Backend } from "../api/backend";
import type { LinkRoute } from "../api/generated/LinkRoute";
import { bytesToBase64 } from "../app/files";
import { openLinkText } from "../app/shellBridge";
import { imageError, MAX_IMAGE_BYTES } from "../contacts/add";
import { t } from "../i18n";
import { Model } from "../onboarding/model";

export type ConnectAppApi = Pick<Backend, "routeLink" | "scanQrFile" | "scanQrImage" | "scanQrScreen" | "cancelScreenScan">;

export type ConnectScanState = "idle" | "reading" | "capturing";

class TooLarge extends Error {}

function acceptConnect(route: LinkRoute): string | null {
  return route.kind === "appConnect" ? null : t("dashpay.connect.entry.notConnect");
}

/** Routes `text` through the same link router as File ▸ Open URI…, accepting only App Connect links. */
export function openConnectLink(api: Pick<Backend, "routeLink">, network: string, text: string): Promise<string | null> {
  return openLinkText(api, network, text, acceptConnect);
}

export class ConnectAppModel extends Model {
  text = "";
  problem: string | null = null;
  submitting = false;
  scan: ConnectScanState = "idle";
  #seq = 0;

  constructor(
    private readonly api: ConnectAppApi,
    private readonly network: string,
    private readonly onOpened: () => void,
  ) {
    super();
  }

  get busy(): boolean {
    return this.submitting || this.scan !== "idle";
  }

  setText(value: string) {
    this.text = value;
    this.problem = null;
    this.changed();
  }

  async submit(): Promise<void> {
    if (this.busy || !this.text.trim()) return;
    const seq = this.#stop();
    this.submitting = true;
    this.problem = null;
    this.changed();
    const why = await openConnectLink(this.api, this.network, this.text);
    if (seq !== this.#seq) return;
    this.submitting = false;
    if (why === null) {
      this.text = "";
      this.problem = null;
      this.changed();
      this.onOpened();
      return;
    }
    this.problem = why;
    this.changed();
  }

  async pasteFromClipboard(readText?: () => Promise<string>): Promise<void> {
    if (this.busy) return;
    const reader = readText ?? (() => navigator.clipboard.readText());
    try {
      const raw = await reader();
      const trimmed = raw.trim();
      if (!trimmed) {
        this.problem = t("dashpay.connect.entry.clipboardEmpty");
      } else {
        this.text = trimmed;
        this.problem = null;
      }
    } catch {
      this.problem = t("dashpay.connect.entry.clipboardFailed");
    }
    this.changed();
  }

  openImage(): Promise<void> {
    return this.#readQr("reading", () => this.api.scanQrFile());
  }

  imageFile(file: Pick<Blob, "size" | "arrayBuffer">): Promise<void> {
    if (file.size > MAX_IMAGE_BYTES) {
      this.#stop();
      this.scan = "idle";
      this.problem = t("contacts.scan.imageTooLarge");
      this.changed();
      return Promise.resolve();
    }
    return this.#readQr("reading", async () => {
      const buffer = await file.arrayBuffer();
      if (buffer.byteLength > MAX_IMAGE_BYTES) throw new TooLarge(t("contacts.scan.imageTooLarge"));
      return this.api.scanQrImage(bytesToBase64(new Uint8Array(buffer)));
    });
  }

  screen(): Promise<void> {
    return this.#readQr("capturing", () => this.api.scanQrScreen());
  }

  cancelScreen() {
    if (this.scan !== "capturing") return;
    this.#stop();
    this.scan = "idle";
    this.changed();
  }

  dispose() {
    this.#stop();
  }

  #stop(): number {
    if (this.scan === "capturing") void this.api.cancelScreenScan().catch(() => undefined);
    return ++this.#seq;
  }

  async #readQr(kind: "reading" | "capturing", read: () => Promise<string[] | null>): Promise<void> {
    const seq = this.#stop();
    this.scan = kind;
    this.problem = null;
    this.changed();
    let texts: string[] | null;
    try {
      texts = await read();
    } catch (e) {
      if (seq !== this.#seq) return;
      this.scan = "idle";
      this.problem = e instanceof TooLarge ? e.message : imageError(e);
      this.changed();
      return;
    }
    if (seq !== this.#seq) return;
    if (texts === null) {
      this.scan = "idle";
      this.changed();
      return;
    }
    let firstProblem: string | null = null;
    for (const raw of texts) {
      const code = raw.trim();
      if (!code) continue;
      const why = await openConnectLink(this.api, this.network, code);
      if (seq !== this.#seq) return;
      if (why === null) {
        this.scan = "idle";
        this.text = "";
        this.problem = null;
        this.changed();
        this.onOpened();
        return;
      }
      firstProblem ??= why;
    }
    this.scan = "idle";
    this.problem = firstProblem ?? t("dashpay.connect.entry.noConnectQr");
    this.changed();
  }
}
