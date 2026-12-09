# Single-page apps

Load the script once (for example in your root component) and use the global API anywhere. No package or wrapper is needed, so it works with every framework and version.

**TypeScript**: download the declarations your server publishes, `https://assistant.example.com/widget/m-ai-a.d.ts`, into your project (for example `src/types/m-ai-a.d.ts`). `window.MAiA` and `window.MAiAConfig` are then fully typed, without the `as any` casts below.

## React

```tsx
import { useEffect } from "react";

export function Assistant({ widgetId, user }: { widgetId: string; user?: { id: string } }) {
  useEffect(() => {
    if (document.querySelector("script[data-m-ai-a-loader]")) return;
    (window as any).MAiAConfig = { widgetId };
    const s = document.createElement("script");
    s.src = "https://assistant.example.com/widget/loader.js";
    s.async = true;
    s.dataset.mAiALoader = "";
    document.body.appendChild(s);
  }, [widgetId]);

  useEffect(() => {
    const identify = () =>
      (window as any).MAiA?.identify(user ? () => fetch("/api/assistant-token").then((r) => r.text()) : null);
    if ((window as any).MAiA) identify();
    else window.addEventListener("m-ai-a:loaded", identify, { once: true });
  }, [user?.id]);

  return null;
}
```

## Vue

```ts
onMounted(() => {
  window.MAiAConfig = { widgetId: "wgt_…" };
  const s = document.createElement("script");
  s.src = "https://assistant.example.com/widget/loader.js";
  s.async = true;
  document.body.appendChild(s);
});
```

## Route changes

The page URL and title are read when a question is sent, so client-side navigation is picked up automatically. Use `MAiA.setContext({ attributes: { … } })` for anything else the assistant should know (current product, plan, page section). Context is shown to the model as untrusted data and is never used for authorization.
