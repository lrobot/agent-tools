type Api = { streamSimple: (model: any, context: any, options: any) => any };
type ResolveApi = (api: string) => Api | Promise<Api>;

let registry: Promise<typeof import("@earendil-works/pi-ai/compat")> | undefined;

async function nativeApi(api: string): Promise<Api> {
  // A bare import lets Pi bind the running host's native transport. Do not use
  // createRequire or import.meta.resolve here: either can load a second,
  // incompatible pi-ai instance into the extension process.
  registry ??= import("@earendil-works/pi-ai/compat").catch((error) => {
    registry = undefined;
    throw error;
  });
  const native = await registry;
  const provider = native.getApiProvider?.(api as any);
  if (!provider) throw new Error(`Pi host API is unavailable: ${api}`);
  return provider;
}

export function mapAliasPayload(
  payload: any,
  publicId: string,
  aliases: Record<string, string>,
): any {
  const upstream = aliases[publicId];
  if (!upstream || upstream === publicId) return payload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return payload;
  return { ...payload, model: upstream };
}

/** Wrap a native Pi stream and translate only the outgoing top-level model ID.
 * Public Pi model IDs, assistant messages, usage, cancellation, and streaming
 * events remain owned by Pi. Existing payload instrumentation runs first.
 */
export function createAliasPayloadStream(
  aliases: Record<string, string>,
  resolveApi: ResolveApi = nativeApi,
) {
  return (model: any, context: any, options: any = {}) => {
    const start = (api: Api) => api.streamSimple(model, context, {
      ...options,
      onPayload: async (payload: any, actualModel: any) => {
        const replacement = await options.onPayload?.(payload, actualModel);
        const current = replacement === undefined ? payload : replacement;
        return mapAliasPayload(current, actualModel?.id ?? model.id, aliases);
      },
    });

    const api = resolveApi(model.api);
    if (!(api instanceof Promise)) return start(api);

    // Native stream creation is asynchronous, but Pi's stream function contract
    // is synchronous. Both consumers await the same native stream; no request
    // is duplicated and no provider events are reserialized.
    const stream = api.then(start);
    void stream.catch(() => {});
    return {
      async *[Symbol.asyncIterator]() { yield* await stream; },
      async result() { return (await stream).result(); },
    };
  };
}
