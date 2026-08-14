import fs from "node:fs";
import vm from "node:vm";

describe("vision WebView request protocol", () => {
  test("echoes the request ID on control responses", () => {
    const source = fs.readFileSync("lib/visionEngine.ts", "utf8");
    const start = source.indexOf("<script>") + "<script>".length;
    const end = source.indexOf("</script>", start);
    const script = source.slice(start, end).replace(/\$\{[\s\S]*?\}/g, "10");
    const posted: Record<string, unknown>[] = [];
    let messageHandler: ((event: { data: string }) => void) | undefined;
    const blankContext = () => ({
      getImageData: () => ({
        width: 1,
        height: 1,
        data: new Uint8ClampedArray(4),
      }),
      drawImage: () => undefined,
    });
    const context = {
      document: {
        getElementById: () => ({ getContext: blankContext }),
      },
      window: {
        addEventListener: (
          type: string,
          handler: (event: { data: string }) => void
        ) => {
          if (type === "message") messageHandler = handler;
        },
        ReactNativeWebView: {
          postMessage: (payload: string) => posted.push(JSON.parse(payload)),
        },
      },
    } as Record<string, unknown>;
    vm.createContext(context);
    vm.runInContext(script, context);

    expect(messageHandler).toBeDefined();
    messageHandler!({
      data: JSON.stringify({
        type: "resetTracking",
        requestId: "vision-42",
      }),
    });

    expect(posted.at(-1)).toEqual({
      type: "trackingReset",
      requestId: "vision-42",
    });
  });
});
