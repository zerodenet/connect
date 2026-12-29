#!/usr/bin/env python3
import json
from pathlib import Path

from generate_marketplace_entry import validate_host_requirements, validate_sink_surfaces
from prepare_dev import VERSION, channel_for

ROOT = Path(__file__).resolve().parents[1]


def load(relative):
    return json.loads((ROOT / relative).read_text())


contract = load("protocol/v1/operations.json")
product = load("marketplace/product-registration.template.json")
release = load("marketplace/release-build.template.json")
zboard = load("zboard/package/manifest.template.json")
sink = load("znet-sink/package/manifest.template.json")
sink_app = load("znet-sink/package/plugin.template.json")

assert contract["schema_version"] == 1
assert contract["status"] == "p0-wire-v1-frozen"
assert product["id"] == release["product_id"] == release["listing"]["id"] == contract["product_id"]
assert product == release["listing"]
targets = {target["host"]: target for target in product["targets"]}
assert set(targets) == {"zboard", "znet-sink"}
assert targets["zboard"]["package_id"] == zboard["id"] == contract["packages"]["zboard"]
assert targets["znet-sink"]["package_id"] == sink["plugin_id"] == contract["packages"]["znet-sink"]
assert release["publisher"] == product["publisher"]
assert release["source_commit"] == "0" * 40
assert product["publisher"]["public_key"] == "A" * 43 + "="
assert sink["source_sha256"] == "0" * 64
assert sink["runtime"] == "javascript-module-v1"
assert sink_app["plugin_id"] == sink["plugin_id"]
assert sink_app["components"][0]["entry"] == "components/provider-source/index.mjs"
assert (ROOT / "znet-sink/src/background.mjs").is_file()
assert (ROOT / "znet-sink/src/session.mjs").is_file()
assert {"subscription_metadata_update", "subscription_sync_complete",
        "persistent_secret_compare_exchange", "storage_compare_exchange", "crypto_random"} <= set(sink["requires_methods"])
assert (ROOT / "znet-sink/src/widget.mjs").is_file()
assert sink_app["pages"][0]["styles"] == ["ui/manage/style.css"]
assert sink_app["pages"][0]["scripts"] == ["ui/manage/page.js"]
assert len(sink_app.get("widgets", [])) == 1
assert sink_app["widgets"][0]["id"] == "connect-overview"
assert sink_app["widgets"][0]["component_id"] == "provider-source"
assert sink_app["widgets"][0]["action"] == "widget.overview"
assert zboard["files"] == {}
for version, channel in [("1.2.30", "stable"), ("0.0.3-dev.202612280845", "dev"), ("2.7.0-rc.2", "rc")]:
    assert channel_for(version) == channel
for invalid in ("v1.0.0", "1.0.0-dev.202612280845.zboard", "1.0.0-rc.00", "01.1.1", "1.0.0-dev.1"):
    assert not VERSION.fullmatch(invalid)
validate_host_requirements({"host": "zboard", "api_version": 1, "ui_bridge": 1})
validate_host_requirements({"host": "znet-sink", "api_version": 1, "requires_methods": ["example_method"]})
for invalid_target in ({"host": "znet-sink", "ui_bridge": 1}, {"host": "zboard", "requires_methods": []},
                       {"host": "znet-sink", "requires_methods": ["bad method"]}, {"host": "zboard", "api_version": False}):
    try:
        validate_host_requirements(invalid_target)
    except ValueError:
        continue
    raise AssertionError("invalid release requirements accepted")
assert len(release["artifacts"]) == 6
assert {Path(item["path"]).suffix for item in release["artifacts"]} == {".zbplugin", ".zspkg"}
zboard_platforms = set(zboard["components"]["server"]["executables"])
zboard_artifacts = {
    f"{item['os']}-{item['arch']}"
    for item in release["artifacts"]
    if Path(item["path"]).suffix == ".zbplugin"
}
assert zboard_artifacts == zboard_platforms
assert all(
    platform in item["path"] and platform in item["url"]
    for item in release["artifacts"]
    if Path(item["path"]).suffix == ".zbplugin"
    for platform in [f"{item['os']}-{item['arch']}"]
)
operation_ids = [item["id"] for item in contract["operations"]]
assert len(operation_ids) == len(set(operation_ids))
assert len(contract["errors"]) == len(set(contract["errors"]))
assert set(targets["zboard"]["capabilities"]) == set(zboard["capabilities"])
zboard_pages = {
    (page["surface"], page["id"]): page["purpose"]
    for page in zboard["contributions"]["pages"]
}
assert zboard_pages == {
    ("account", "authorized-devices"): "business",
    ("admin", "client-communication"): "configuration",
}
assert set(targets["znet-sink"]["capabilities"]) == {
    request["capability"] for request in sink["required"] + sink["optional"]
}
assert set(targets["znet-sink"]["surfaces"]) == {
    "znet-sink.ui.management.v1",
    "znet-sink.ui.widget.v1",
}
surfaces = load("znet-sink/package/registration.template.json")["surfaces"]
assert set(surfaces) == set(targets["znet-sink"]["surfaces"])
validate_sink_surfaces(surfaces, sink_app["widgets"])
for invalid, widgets in [
    (surfaces[:1], sink_app["widgets"]),
    (surfaces + ["unsupported"], sink_app["widgets"]),
    (surfaces + surfaces[:1], sink_app["widgets"]),
    (surfaces, []),
    (surfaces, [dict(sink_app["widgets"][0], action="other")]),
]:
    try:
        validate_sink_surfaces(invalid, widgets)
    except ValueError:
        continue
    raise AssertionError("invalid widget registration accepted")
assert (ROOT / "znet-sink/ui/management.html").is_file()
assert (ROOT / "znet-sink/ui/style.css").is_file()
assert (ROOT / "znet-sink/ui/page.js").is_file()
assert (ROOT / "zboard/ui/account/index.html").is_file()
assert (ROOT / "zboard/ui/admin/index.html").is_file()
prepare_source = (ROOT / "scripts/prepare_dev.py").read_text()
build_source = (ROOT / "scripts/build_dev.sh").read_text()
assert '"required": []' not in prepare_source
assert '"optional": []' not in prepare_source
assert "-X main.pluginVersion=${version}" in build_source
marketplace_source = (ROOT / "scripts/generate_marketplace_entry.py").read_text()
verify_source = (ROOT / "tools/verifydev/main.go").read_text()
assert 'znet-sink.plugin-package.v1' in marketplace_source
assert 'znet-sink.plugin-package.v1' in verify_source
admin_page = (ROOT / "zboard/ui/admin/index.html").read_text()
account_page = (ROOT / "zboard/ui/account/index.html").read_text()
assert "call('config.load')" in admin_page
assert "call('config.save'" in admin_page
assert "type:'ui.resize'" in admin_page
assert "此构建尚未包含 Connect 服务端" not in admin_page
assert "setInterval" not in admin_page
assert "page.call" in account_page and "devices.revoke" in account_page

# Connect adapters may consume only public host contracts. Keep accidental host-internal imports,
# direct database access, and browser network bypasses out of the plugin repository.
for source in (ROOT / "zboard/runtime").glob("*.go"):
    text = source.read_text()
    for forbidden in (
        "github.com/zerodenet/zboard/backend/internal/",
        '"database/sql"',
        '"gorm.io/',
    ):
        assert forbidden not in text, f"{source.relative_to(ROOT)} crosses host boundary: {forbidden}"
for source in [
    ROOT / "znet-sink/ui/management.html",
    ROOT / "znet-sink/ui/page.js",
    *sorted((ROOT / "znet-sink/src").glob("*.mjs")),
]:
    text = source.read_text()
    for forbidden in ("fetch(", "XMLHttpRequest", "__TAURI__", "window.__TAURI__"):
        assert forbidden not in text, f"{source.relative_to(ROOT)} bypasses the public host bridge: {forbidden}"
print("repository contracts are internally consistent and release placeholders remain blocked")
