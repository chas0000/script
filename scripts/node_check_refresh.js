// 节点检测刷新:定时检测指定节点是否可用,不通(但直连正常)时,
// 通过 Loon 自己的 MCP HTTP API(127.0.0.1:9270)自动刷新对应订阅。
// 适用于 IP4P 等端口会动态变化、刷新订阅即可恢复的节点。
//
// 插件以固定 30 秒的 cron 唤醒本脚本,实际检测间隔由插件参数
// interval_h / interval_m / interval_s(时/分/秒)决定,脚本内部节流。
//
// $argument(插件参数对象):
//   sub_name      要刷新的订阅名(必填)
//   node_name     要检测的节点名(必填)
//   token         Loon MCP Bearer token,在插件参数里本地填写(必填;2026-12-23 实测本机脚本调用也返回 401,不能省)
//   interval_h    检测间隔-时(默认 0)
//   interval_m    检测间隔-分(默认 2)
//   interval_s    检测间隔-秒(默认 0)
//   cooldown_min  两次刷新之间的冷却分钟数(默认 10)
//   notify        刷新时是否发通知(默认 true)

(function () {
  var cfg = {};
  try {
    cfg = typeof $argument === "string" ? JSON.parse($argument || "{}") : ($argument || {});
  } catch (e) {
    console.log("node-check-refresh: bad $argument: " + e);
    $done();
    return;
  }

  var subName = cfg.sub_name || "";
  var nodeName = cfg.node_name || "";
  var token = cfg.token || "";
  var testUrl = cfg.test_url || "https://cp.cloudflare.com/generate_204";
  var intervalSec =
    (Number(cfg.interval_h) || 0) * 3600 +
    (Number(cfg.interval_m) || 0) * 60 +
    (Number(cfg.interval_s) || 0);
  if (!(intervalSec > 0)) intervalSec = 120;
  var cooldownMs = (Number(cfg.cooldown_min) > 0 ? Number(cfg.cooldown_min) : 10) * 60 * 1000;
  var notify = cfg.notify !== false && cfg.notify !== "false";
  var probeTimeoutMs = 5000;

  if (!subName || !nodeName || !token) {
    console.log("node-check-refresh: missing sub_name/node_name/token, skip");
    $done();
    return;
  }

  // 节流:cron 每 30 秒唤醒一次,没到间隔直接退出。
  // 留 5 秒容差,避免 tick 对齐漂移导致整整多等一个周期。
  var runKey = "node-check-refresh:last-run:" + nodeName;
  var now = Date.now();
  var lastRun = Number($persistentStore.read(runKey) || 0);
  if (lastRun && now - lastRun < intervalSec * 1000 - 5000) {
    $done();
    return;
  }
  $persistentStore.write(String(now), runKey);

  function probe(node, cb) {
    $httpClient.get(
      { url: testUrl, timeout: probeTimeoutMs, node: node, "auto-redirect": false },
      function (error, response) {
        var ok = !error && response && response.status >= 200 && response.status < 400;
        cb(!!ok, error ? String(error) : "status " + (response && response.status));
      }
    );
  }

  function refresh() {
    var refreshKey = "node-check-refresh:last-refresh:" + subName;
    var last = Number($persistentStore.read(refreshKey) || 0);
    if (last && Date.now() - last < cooldownMs) {
      console.log("node-check-refresh: node down but in cooldown, skip refresh");
      $done();
      return;
    }
    // 先记录尝试时间,刷新失败也进入冷却,避免每个周期都重试。
    $persistentStore.write(String(Date.now()), refreshKey);

    $httpClient.post(
      {
        url: "http://127.0.0.1:9270/mcp",
        timeout: 30000,
        node: "DIRECT", // 必须:默认路由到不了本机 MCP(2026-12-22 实测)
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "loon_node_subscription_refresh", arguments: { name: subName } }
        })
      },
      function (error, response, data) {
        var text = typeof data === "string" ? data : "";
        // Streamable HTTP 可能回 SSE("data: {...}")或普通 JSON。
        var payload = text;
        var m = text.match(/^data:\s*(.+)$/m);
        if (m) payload = m[1];
        var rpcError = null;
        try {
          var parsed = JSON.parse(payload);
          if (parsed.error) rpcError = JSON.stringify(parsed.error);
          else if (parsed.result && parsed.result.isError) rpcError = "tool isError";
        } catch (e) {
          if (!error && response && response.status === 200) rpcError = null;
          else rpcError = "unparseable response";
        }
        if (!error && response && response.status === 200 && !rpcError) {
          console.log("node-check-refresh: refreshed subscription " + subName);
          if (notify) $notification.post("节点检测刷新", subName, "节点不通，已自动刷新订阅");
        } else {
          console.log(
            "node-check-refresh: refresh failed error=" + error +
            " status=" + (response && response.status) + " rpc=" + rpcError
          );
          if (notify) $notification.post("节点检测刷新失败", subName, "刷新订阅失败，看脚本日志");
        }
        $done();
      }
    );
  }

  var stateKey = "node-check-refresh:state:" + nodeName;

  probe(nodeName, function (ok, why) {
    if (ok) {
      console.log("node-check-refresh: node ok");
      $persistentStore.write("ok", stateKey);
      $done();
      return;
    }
    console.log("node-check-refresh: node probe failed (" + why + "), retry once");
    setTimeout(function () {
      probe(nodeName, function (ok2, why2) {
        if (ok2) {
          console.log("node-check-refresh: node ok on retry");
          $persistentStore.write("ok", stateKey);
          $done();
          return;
        }
        console.log("node-check-refresh: node down (" + why2 + "), checking DIRECT");
        probe("DIRECT", function (directOk, directWhy) {
          if (!directOk) {
            console.log("node-check-refresh: DIRECT also down (" + directWhy + "), phone offline, skip");
            $done();
            return;
          }
          // 节点确认失败:从正常变为失败时推一条通知,持续失败期间不重复推。
          if ($persistentStore.read(stateKey) !== "down") {
            if (notify) $notification.post("节点检测刷新", nodeName, "节点检测失败，正在自动刷新订阅");
          }
          $persistentStore.write("down", stateKey);
          refresh();
        });
      });
    }, 2000);
  });
})();
