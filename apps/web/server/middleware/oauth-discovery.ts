// Expose RFC 9728 and RFC 8414 at the public origin, outside the /api proxy.
export default defineEventHandler((event) => {
  const path = getRequestURL(event).pathname;
  if (
    ![
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/api/v1/mcp",
      "/.well-known/oauth-authorization-server",
    ].includes(path)
  )
    return;
  return proxyRequest(event, useRuntimeConfig().apiUrl + path, {
    fetchOptions: { redirect: "manual" },
  });
});
