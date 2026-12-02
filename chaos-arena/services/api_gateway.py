from fastapi import Header
from fastapi.responses import JSONResponse

from .base import EPOCH_HEADER, TRACE_HEADER, Service
from .config import Checkout, MEM_CAP, service_url
from .telemetry import trace_id

class GatewayService(Service):
    uses_http = True

    async def remediate(self, action: str, params: dict) -> str:
        assert action == MEM_CAP
        previous = self.client
        self.client = self.open_http()
        # The control handler cancels and drains tracked requests before swapping clients.
        if previous:
            await previous.aclose()
        return "Gateway runtime restarted with a fresh upstream HTTP connection pool."


service = GatewayService("api-gateway")
app = service.app()


@app.post("/api/checkout")
async def checkout(body: Checkout, incoming_trace: str | None = Header(default=None, alias=TRACE_HEADER),
                   incoming_epoch: str | None = Header(default=None, alias=EPOCH_HEADER)):
    trace = incoming_trace or trace_id()
    with service.track_request(incoming_epoch) as observation:
        started = observation.requests.start()
        url = service_url("order-service") + "/api/orders"
        failed, scale = None, 1.0
        try:
            status, detail, scale = await service.forward(url, body.model_dump(), trace, observation, "order-service", 4.8)
            service.require_current(observation)
            failed = status >= 400
            if failed:
                service.telemetry.log("ERROR", trace, f"Upstream {detail} calling {url}")
                return JSONResponse({"ok": False, "trace_id": trace}, status_code=504 if status == 504 else 502)
            return {"ok": True, "trace_id": trace}
        finally:
            if service.is_current(observation):
                observation.requests.finish(started, failed, scale)
