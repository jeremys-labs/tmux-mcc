import { useEffect } from 'react';
import { useConnectionStore } from '../stores/connectionStore';

const POLL_INTERVAL_MS = 30_000;

/** Shows the dashboard as connected whenever its own server answers. */
export function useHealthCheck(): void {
  const setGatewayStatus = useConnectionStore((s) => s.setGatewayStatus);
  const setMetrics = useConnectionStore((s) => s.setMetrics);

  useEffect(() => {
    let mounted = true;

    async function checkHealth() {
      const start = Date.now();
      const ok = await fetch('/api/health').then((res) => res.ok, () => false);
      if (!mounted) return;
      setMetrics({ latency: ok ? Date.now() - start : 0 });
      setGatewayStatus(ok ? 'connected' : 'disconnected');
    }

    checkHealth();
    const interval = setInterval(checkHealth, POLL_INTERVAL_MS);
    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, [setGatewayStatus, setMetrics]);
}
