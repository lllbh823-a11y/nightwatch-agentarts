from dataclasses import dataclass
from difflib import unified_diff

from .config import S1, S6

CONFIG_PATH = "config/order-service.yaml"


@dataclass(frozen=True)
class Release:
    version: str
    commit: str
    payment_path: str
    timeout_ms: int
    summary: str

    def config_lines(self) -> list[str]:
        return [
            f"payment_endpoint: http://payment-service:8103{self.payment_path}\n",
            f"timeout_ms: {self.timeout_ms}\n",
        ]


STABLE = Release("v2.5.0", "7e8c250", "/v1/pay", 3000, "Stable payment config")
RELEASES = {
    S1: Release("v2.5.1", "a93f12c", "/v2/pay_invalid", 50, "update upstream payment timeout and retry config"),
    S6: Release("v2.5.2", "b74d21e", "/v2/pay_invalid_hotfix", 80, "update payment endpoint for release hotfix"),
}
BASELINE_COMMITS = {
    "f9240b1": ("api-gateway", "order_timeout_ms: 4500\n", "order_timeout_ms: 4800\n"),
    "bc192a0": ("payment-service", "pool_size: 40\n", "pool_size: 50\n"),
    "d6a0e91": ("inventory-service", "cache_capacity: 128\n", "cache_capacity: 256\n"),
}


def commit_diff(commit_sha: str) -> dict | None:
    if commit_sha in BASELINE_COMMITS:
        service_id, old_line, new_line = BASELINE_COMMITS[commit_sha]
        return config_diff(commit_sha, service_id, [old_line], [new_line])
    release = next((release for release in RELEASES.values() if release.commit == commit_sha), None)
    if commit_sha == STABLE.commit:
        old = Release("v2.4.9", "", "/v1/pay", 2500, "")
        release = STABLE
    elif release:
        old = STABLE
    else:
        return None
    return config_diff(commit_sha, "order-service", old.config_lines(), release.config_lines())


def config_diff(commit_sha: str, service_id: str, old: list[str], new: list[str]) -> dict:
    path = CONFIG_PATH if service_id == "order-service" else f"config/{service_id}.yaml"
    diff = "".join(unified_diff(old, new, f"a/{path}", f"b/{path}"))
    return {"commit_sha": commit_sha, "service_id": service_id, "files": [{"path": path, "diff": diff}]}
