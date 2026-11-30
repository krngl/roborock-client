# /// script
# requires-python = ">=3.12"
# dependencies = ["python-roborock==7.38.0"]
# ///
import argparse
import asyncio
import json
import os

from roborock.web_api import RoborockApiClient


def write_env_file(path: str, devices: list[dict], device: str | None) -> None:
    matches = [d for d in devices if device in (None, d["name"], d["duid"])]
    if len(matches) != 1:
        names = ", ".join(f'{d["name"]} ({d["duid"]})' for d in devices)
        raise SystemExit(f"--env-file needs exactly one device, pick one with --device: {names}")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as file:
        file.write(f'ROBOROCK_LOCAL_KEY={matches[0]["localKey"]}\n')
    for d in devices:
        d["localKey"] = f"<written to {path}>" if d is matches[0] else "<hidden>"


async def main(email: str, env_file: str | None, device: str | None) -> None:
    client = RoborockApiClient(email)
    await client.request_code_v4()
    code = input(f"Code sent to {email}: ").strip()
    user_data = await client.code_login_v4(code)
    home = await client.get_home_data_v3(user_data)

    products = {product.id: product for product in home.products}
    devices = [
        {
            "name": device.name,
            "model": products[device.product_id].model if device.product_id in products else None,
            "duid": device.duid,
            "localKey": device.local_key,
            "protocolVersion": device.pv,
            "firmware": device.fv,
        }
        for device in home.get_all_devices()
    ]
    if env_file:
        write_env_file(env_file, devices, device)
    rooms = {str(room.id): room.name for room in home.rooms}
    print(json.dumps({"devices": devices, "rooms": rooms}, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Print the local keys of your Roborock devices and your room names")
    parser.add_argument("--email", required=True)
    parser.add_argument("--env-file", help="write ROBOROCK_LOCAL_KEY to this file instead of printing the key")
    parser.add_argument("--device", help="name or duid of the device for --env-file, if you have more than one")
    args = parser.parse_args()
    asyncio.run(main(args.email, args.env_file, args.device))
