interface DemoTransport {
  request: typeof requestResponse;
  reset: () => void;
}

let demo: DemoTransport | undefined;

/** Install the isolated transport before mounting the public demonstration. */
export function installDemoTransport(transport: DemoTransport) {
  demo = transport;
}

/** Identify the public demonstration without reading build flags in shared components. */
export function isDemo() {
  return demo !== undefined;
}

/** Restore the fixture data and discard receipts from the previous simulation. */
export function resetDemo() {
  demo?.reset();
}

/** Send API traffic through the selected transport, including binary previews. */
export function requestResponse(url: string, options?: RequestInit): Promise<Response> {
  return demo ? demo.request(url, options) : fetch(url, options);
}
