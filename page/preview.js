if (!globalThis.magpie) {
  const originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (input, options = {}) => originalFetch(input, {
    ...options,
    headers: { ...options.headers, Origin: "null" },
  });
  globalThis.magpie = {
    ready: Promise.resolve(),
    service: `${location.origin}/inspector-api`,
    options: {
      get: async () => {
        const response = await fetch(`${location.origin}/inspector-config.json`);
        return response.json();
      },
      set: async (options) => options,
    },
  };
}
