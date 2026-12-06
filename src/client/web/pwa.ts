import { isTauriRuntime } from "../tauriClient";

export interface ServiceWorkerGuardEnv {
  isProd: boolean;
  isTauri: boolean;
  isSecureContext: boolean;
  hasServiceWorker: boolean;
}

export function shouldRegisterServiceWorker(env: ServiceWorkerGuardEnv): boolean {
  return env.isProd && !env.isTauri && env.isSecureContext && env.hasServiceWorker;
}

export function registerWebServiceWorker(options?: {
  isProd?: boolean;
  onError?: (err: unknown) => void;
}): void {
  const reportError = (err: unknown) => {
    if (options?.onError) {
      options.onError(err);
    } else {
      console.warn("[mize-pwa] Service worker registration failed:", err);
    }
  };

  try {
    if (typeof window === "undefined" || typeof navigator === "undefined") return;

    const isProd = options?.isProd ?? Boolean(import.meta.env?.PROD);
    const isTauri = isTauriRuntime();
    const sw = "serviceWorker" in navigator ? navigator.serviceWorker : undefined;
    const hasServiceWorker = Boolean(sw && typeof sw.register === "function");

    if (
      !shouldRegisterServiceWorker({
        isProd,
        isTauri,
        isSecureContext: Boolean(window.isSecureContext),
        hasServiceWorker,
      })
    ) {
      return;
    }

    const doRegister = () => {
      try {
        Promise.resolve(
          navigator.serviceWorker.register("/sw.js", {
            scope: "/",
            updateViaCache: "none",
          })
        ).catch(reportError);
      } catch (err) {
        reportError(err);
      }
    };

    if (typeof document !== "undefined" && document.readyState !== "complete") {
      window.addEventListener("load", doRegister, { once: true });
    } else {
      doRegister();
    }
  } catch (err) {
    reportError(err);
  }
}
