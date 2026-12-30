import os
import requests


class WhatsAppOtpClient:
    def __init__(self, base_url: str | None = None, api_key: str | None = None, timeout: int = 20):
        self.base_url = (base_url or os.getenv("WA_SERVICE_URL", "")).rstrip("/")
        self.api_key = api_key or os.getenv("WA_API_KEY", "")
        self.timeout = timeout

    def _headers(self) -> dict:
        return {
            "x-api-key": self.api_key,
            "Content-Type": "application/json",
        }

    def health(self) -> dict:
        r = requests.get(f"{self.base_url}/health", timeout=self.timeout)
        r.raise_for_status()
        return r.json()

    def reset_auth(self) -> dict:
        r = requests.post(f"{self.base_url}/reset-auth", headers=self._headers(), timeout=self.timeout)
        r.raise_for_status()
        return r.json()

    def request_pair_code(self, number: str) -> dict:
        clean = "".join(ch for ch in number if ch.isdigit())
        r = requests.post(
            f"{self.base_url}/pair",
            headers=self._headers(),
            json={"number": clean},
            timeout=self.timeout,
        )
        r.raise_for_status()
        return r.json()

    def send_otp(self, number: str, otp: str) -> dict:
        clean = "".join(ch for ch in number if ch.isdigit())
        r = requests.post(
            f"{self.base_url}/send-otp",
            headers=self._headers(),
            json={"number": clean, "otp": str(otp).strip()},
            timeout=self.timeout,
        )
        r.raise_for_status()
        return r.json()


if __name__ == "__main__":
    client = WhatsAppOtpClient(
        base_url="https://vvvv.koyeb.app",
        api_key="shehan_otp_2026",
    )
    print("Health:", client.health())
    # print("Pair:", client.request_pair_code("94771234567"))
    # print("Send:", client.send_otp("94771234567", "112233"))
