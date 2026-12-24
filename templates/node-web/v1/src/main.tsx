import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

function ServiceStatus() {
  const [generation, refresh] = useState(0);
  const [status, setStatus] = useState("Consultando…");
  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    setStatus("Consultando…");
    fetch("/api/health", { signal: controller.signal, cache: "no-store" })
      .then(async r => {
        if (!r.ok || (await r.json()).status !== "ok") throw Error();
        setStatus("Servicio disponible");
      })
      .catch(() => setStatus("Sin conexión con la API"))
      .finally(() => clearTimeout(timeout));
    return () => { clearTimeout(timeout); controller.abort(); };
  }, [generation]);
  return <>
    <h1>Estado del servicio</h1>
    <p role="status">{status}</p>
    <button disabled={status === "Consultando…"} onClick={() => refresh(n => n + 1)}>Volver a consultar</button>
  </>;
}

createRoot(document.getElementById("root")!).render(<ServiceStatus />);
