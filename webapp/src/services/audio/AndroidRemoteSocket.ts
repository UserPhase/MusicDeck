type Port = Pick<MessagePort, "onmessage" | "postMessage">;
type Socket = Pick<WebSocket, "onopen" | "onmessage" | "onclose" | "onerror" | "readyState" | "bufferedAmount" | "send" | "close">;

function bridge(): Port | undefined {
  return (window as Window & { musicdeckAndroidRemote?: Port }).musicdeckAndroidRemote;
}

export function hasAndroidRemoteSocket() { return Boolean(bridge()); }

let connectionSequence = 0;
export class AndroidRemoteSocket implements Socket {
  readonly bufferedAmount = 0;
  readyState: number = WebSocket.CONNECTING;
  onopen: Socket["onopen"] = null;
  onmessage: Socket["onmessage"] = null;
  onclose: Socket["onclose"] = null;
  onerror: Socket["onerror"] = null;
  private readonly id = ++connectionSequence;
  private readonly port: Port;
  private readonly receive = (event: MessageEvent) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.id !== this.id || this.readyState === WebSocket.CLOSED) return;
    const socket = this as unknown as WebSocket;
    if (message.event === "open") {
      this.readyState = WebSocket.OPEN;
      this.onopen?.call(socket, new Event("open"));
    } else if (message.event === "message" && typeof message.data === "string") {
      this.onmessage?.call(socket, new MessageEvent("message", { data: message.data }));
    } else if (message.event === "close") {
      this.readyState = WebSocket.CLOSED;
      if (this.port.onmessage === this.receive) this.port.onmessage = null;
      this.onclose?.call(socket, new CloseEvent("close", { code: message.code, reason: message.reason }));
    }
  };

  constructor(account: string, deviceId: string) {
    const port = bridge();
    if (!port) throw new Error("Android device control is unavailable.");
    this.port = port;
    port.onmessage = this.receive;
    this.post("attach", { account, deviceId });
  }

  private post(action: string, payload: object = {}) {
    this.port.postMessage(JSON.stringify({ id: this.id, action, ...payload }));
  }

  send(data: string) { this.post("send", { data }); }

  close() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    if (this.port.onmessage === this.receive) this.port.onmessage = null;
    this.post("detach");
  }
}
