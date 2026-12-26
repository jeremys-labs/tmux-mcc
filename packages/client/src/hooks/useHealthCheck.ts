import { useEffect } from 'react';
import { useConnectionStore } from '../stores/connectionStore';

const POLL_INTERVAL_MS = 30_000;

/** The dashboard is connected whenever its own server answers. */
export async function checkHealth(): Promise<{ status: 'connected' | 'disconnected'; latency: number }> {
  const start = Date.now();
  const ok = await fetch('/api/health').then((res) => res.ok, () => false);
  return ok ? { status: 'connected', latency: Date.now() - start } : { status: 'disconnected', latency: 0 };
}

export function useHealthCheck(): void {
  const setGatewayStatus = useConnectionStore((s) => s.setGatewayStatus);
  const setMetrics = useConnectionStore((s) => s.setMetrics);

  useEffect(() => {
    let mounted = true;

    async function poll() {
      const { status, latency } = await checkHealth();
      if (!mounted) return;
      setMetrics({ latency });
      setGatewayStatus(status);
    }

    poll();
    const interval = setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, [setGatewayStatus, setMetrics]);
}
