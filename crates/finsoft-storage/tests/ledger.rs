use chrono::{DateTime, NaiveDate};
use finsoft_core::{costs::TradingCosts, risk::chandelier_stop_cooling};
use finsoft_storage::{
    BasisConfirmation, BasisExpectation, BasisHistoryVersion, LedgerReader, LedgerWriteError,
    LedgerWriter, PositionExpectation, PositionUpdate, PositionWrite, SaleReason,
    SignalExpectation, SignalWrite, SnapshotVersion, WatchInsert, WatchVersion,
};
use serde_json::{Value, json};
use std::{fs, path::Path, process::Command};

/// 用真实 Node 存储创建隔离账本，避免把生产 schema 重写为测试夹具。
fn seed_node_ledger(database: &Path) -> Value {
    node_ledger(
        database,
        r#"
import { normalizeSymbol } from './src/input.js';
import { FinancialStore } from './src/store.js';

const store = new FinancialStore(process.argv[1]);
try {
  store.db.exec('DELETE FROM watchlist');
  const stock = store.saveWatchItem({ ...normalizeSymbol('SH600000'), name:'浦发银行', preferredStrategy:'atr_vol_trend' });
  const holding = store.openInitialStockPosition(stock.id, { expectedRevision:stock.decisionRevision, costPrice:10.37, holdingShares:300 });
  store.saveWatchItem({ ...normalizeSymbol('SH510300'), name:'沪深300ETF', enabled:false });
  const signal = { targetKey:holding.secid, targetName:holding.name, targetKind:holding.kind, capturedAt:'2026-12-15T07:10:00.000Z',
    price:11.1, score:71, action:'buy', actionLabel:'买入', confidence:70, dimensions:{ trend:60 },
    reasons:['确认成交'], risks:[], levels:{ decisionRevision:holding.decisionRevision, watchId:holding.id } };
  const first = store.recordSignal(signal, { forceHistory:true });
  store.updateSignalEmail(first.id, { emailed:true, emailStatus:'部分送达', deliveredChannels:['bark'], deliveredAt:1797312600000 });
  store.recordSignal({ ...signal, capturedAt:'2026-12-15T07:12:00.000Z', price:11.23 });
  store.db.exec('CREATE TABLE intraday_bars(ts TEXT, close REAL); INSERT INTO intraday_bars VALUES (\'2026-12-15 15:00\',11.2);');
  const rows = sql => store.db.prepare(sql).all();
  process.stdout.write(JSON.stringify({
    watchlist:store.listWatchlist(),
    latestSignals:rows('SELECT * FROM latest_target_snapshots ORDER BY targetKey'),
    signalHistory:rows('SELECT * FROM signals ORDER BY capturedAt DESC, rowid DESC'),
    signalDeliveries:rows('SELECT * FROM signal_deliveries ORDER BY signalId, channel')
  }));
} finally {
  store.close();
}
"#,
    )
}

fn node_ledger(database: &Path, script: &str) -> Value {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let output = Command::new("node")
        .current_dir(root)
        .args(["--input-type=module", "--eval", script])
        .arg(database)
        .output()
        .expect("启动 Node 账本夹具");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).expect("Node 账本参照数据")
}

fn normalized_json_numbers(value: Value) -> Value {
    match value {
        Value::Number(number) => number
            .as_f64()
            .map(Value::from)
            .unwrap_or(Value::Number(number)),
        Value::Array(items) => {
            Value::Array(items.into_iter().map(normalized_json_numbers).collect())
        }
        Value::Object(items) => Value::Object(
            items
                .into_iter()
                .map(|(key, value)| (key, normalized_json_numbers(value)))
                .collect(),
        ),
        other => other,
    }
}

#[test]
fn replays_node_position_endpoint_against_the_rust_ledger() {
    let directory = tempfile::tempdir().unwrap();
    let node_db = directory.path().join("finsoft.sqlite");
    let rust_db = directory.path().join("rust.sqlite");
    let expected = node_ledger(
        &node_db,
        r#"
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { analyzeTarget } from './src/analyzer.js';
import { startApp } from './src/main.js';
import { normalizeSymbol } from './src/input.js';
import { getShanghaiTime } from './src/tradingClock.js';

const root = dirname(process.argv[1]);
const app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'sandbox' });
try {
  const { store } = app;
  const item = store.saveWatchItem({ ...normalizeSymbol('SH600000'), name: '浦发银行',
    preferredStrategy: 'atr_vol_trend', positionStatus: 'holding', positionOpenedAt: '2026-11-11T02:00:00.000Z',
    costPrice: 10, holdingShares: 300, targetSellPrice: 13, stopLossPrice: 9 });
  const lockedDate = getShanghaiTime(Date.now()).dateStr;
  const pending = '2026-11-12';
  const breakKey = '2026-11-12:replacement';
  store.db.prepare(`UPDATE watchlist SET lockedShares=100, lockedSharesDate=?, stopStage='active',
    stopInitPrice=9, stopEffectivePrice=9.5, pendingValuationRebaseDate=?, stopInputSnapshot=? WHERE id=?`)
    .run(lockedDate, pending, JSON.stringify({ savedSession: true }), item.id);
  store.db.prepare(`INSERT INTO market_daily_history (symbol, valid, snapshot, sourceDomain) VALUES (?, 1, ?, 'sandbox')`)
    .run(item.tencentCode, JSON.stringify({ lastPriceBasisBreak: { date: pending, key: breakKey } }));
  store.db.prepare('VACUUM INTO ?').run(join(root, 'rust.sqlite'));

  const token = new URLSearchParams(new URL(app.launchUrl).hash.slice(1)).get('session');
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const login = await fetch(app.origin + '/api/session', { method: 'POST', headers, body: JSON.stringify({ token }) });
  assert.equal(login.status, 200);
  headers.Authorization = 'Bearer ' + (await login.json()).session;
  const cases = [
    ['同时更新成本和股数', 'holding', { costPrice: 11, holdingShares: 400, trimmedOnce: true }, 200],
    ['无字段编辑保留历史输入', 'holding', {}, 200],
    ['减仓先扣可卖股数', 'holding', { holdingShares: 250 }, 200],
    ['明确清空成本和股数', 'holding', { costPrice: null, holdingShares: null }, 200],
    ['零股与未知股数区分', 'holding', { holdingShares: 0, peakPrice: 12 }, 200],
    ['基准凭证过期', 'holding', { confirmCurrentBasis: true, costPrice: 9, holdingShares: 200,
      valuationRebaseDate: pending, valuationBreakKey: 'old' }, 409],
    ['基准凭证匹配但缺少实际股数', 'holding', { confirmCurrentBasis: true, costPrice: 9,
      valuationRebaseDate: pending, valuationBreakKey: breakKey }, 400],
    ['确认当前基准', 'holding', { confirmCurrentBasis: true, costPrice: 9, holdingShares: 200,
      valuationRebaseDate: pending, valuationBreakKey: breakKey }, 200],
    ['确认不能附带止损清仓', 'sold_watch', { confirmCurrentBasis: true, stopLossSale: true, lastSellPrice: 8 }, 400],
    ['止损清仓使用实际成交时间', 'sold_watch', { stopLossSale: true, lastSellPrice: 8,
      lastSellAt: '2026-12-14T06:00:00.000Z' }, 200],
    ['卖后重新确认观察价', 'sold_watch', { confirmCurrentBasis: true, lastSellPrice: 8.5 }, 200],
    ['空仓清除交易状态', 'flat', {}, 200],
    ['旧表单版本不能覆盖', 'holding', { decisionRevision: 0, costPrice: 8 }, 409],
    ['缺少标的', 'holding', { id: 'missing', costPrice: 8 }, 404],
    ['重新建仓开始新的锁定日', 'holding', { costPrice: 10, holdingShares: 100 }, 200],
  ];
  const stages = [];
  for (const [label, positionStatus, patch, expectedStatus] of cases) {
    const before = store.watchItem(item.id);
    const input = { id: item.id, decisionRevision: before.decisionRevision, positionStatus, ...patch };
    const sentAt = Date.now();
    const response = await fetch(app.origin + '/api/watchlist/position', {
      method: 'POST', headers, body: JSON.stringify(input)
    });
    const data = await response.json();
    const row = store.watchItem(item.id);
    assert.equal(response.status, expectedStatus, label + JSON.stringify(data));
    if (response.ok) assert.deepEqual(data, { ...row }, label);
    else assert.deepEqual(row, before, label);
    const latestInput = row.stopInputSnapshot === before.stopInputSnapshot ? null
      : JSON.parse(row.stopInputSnapshot)?.mutatedAt;
    const effectiveTime = [
      latestInput, ...['positionOpenedAt', 'positionBasisAt', 'lastSellAt']
        .filter(key => row[key] !== before[key]).map(key => row[key])
    ].map(value => Date.parse(value)).find(value => value >= sentAt) ?? sentAt;
    stages.push({ label, input, now: effectiveTime, status: response.status, code: response.ok ? null : data.code, row });
  }
  const sold = stages.find(stage => stage.input.stopLossSale && stage.status === 200).row;
  const tradingDates = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-21'];
  const cooldown = [true, false].map(intraday => {
    const verifiedDates = intraday ? tradingDates.slice(0, -1) : tradingDates;
    const finalizedDate = verifiedDates.at(-1);
    const quoteDate = tradingDates.at(-1);
    const capturedAt = quoteDate + (intraday ? 'T10:10:00+08:00' : 'T15:10:00+08:00');
    const bars = verifiedDates.map(date => ({ date, open: 10, high: 10, low: 10, close: 10, volume: 1_000 }));
    const signal = analyzeTarget({
      watchItem: sold, capturedAt, quote: { quoteDate, quoteObservedAt: Date.parse(capturedAt), price: 10, prevClose: 10 },
      dailyKline: bars, dailyKlineAligned: true, volumePriceDailyKline: intraday ? [] : bars,
      marketHistoryLastDate: finalizedDate, positionCalendar: { dates: verifiedDates }
    }, null, {});
    const active = signal.risks.some(reason => reason.includes('5 个交易日冷却期'));
    assert.equal(active, intraday);
    if (active) assert.equal(signal.action, 'hold');
    return { active, verifiedDates, finalizedDate };
  });
  process.stdout.write(JSON.stringify({ id: item.id, costs: store.settings().tradingCosts, stages, cooldown }));
} finally {
  await app.close();
}
"#,
    );

    let mut writer = LedgerWriter::open_existing(&rust_db).unwrap();
    let mut reader = LedgerReader::open(&rust_db).unwrap();
    let costs = serde_json::from_value(expected["costs"].clone()).unwrap();
    let watch_id = expected["id"].as_str().unwrap();
    let compare = |mut row: Value| {
        if let Some(raw) = row["stopInputSnapshot"].as_str() {
            row["stopInputSnapshot"] = serde_json::from_str(raw).unwrap();
        }
        normalized_json_numbers(row)
    };
    let stages = expected["stages"].as_array().unwrap();
    assert_eq!(stages[0]["row"]["lockedShares"], 200);
    assert_eq!(stages[2]["row"]["lockedShares"], 200);
    assert!(stages[3]["row"]["holdingShares"].is_null());
    assert_eq!(stages[4]["row"]["holdingShares"], 0);
    assert_eq!(
        stages[7]["row"]["positionBasisBreakKey"],
        "2026-11-12:replacement"
    );
    assert_eq!(
        stages[9]["row"]["lastStopLossAt"],
        "2026-12-14T06:00:00.000Z"
    );
    assert_eq!(stages[14]["row"]["lockedShares"], 100);
    for stage in stages {
        let input = &stage["input"];
        let version = WatchVersion {
            id: input["id"].as_str().unwrap().to_owned(),
            revision: input["decisionRevision"].as_i64().unwrap(),
        };
        let request: PositionUpdate = serde_json::from_value(input.clone()).unwrap();
        let result =
            writer.update_watch_position(&version, &request, costs, stage["now"].as_i64().unwrap());
        let (status, code) = match result {
            Ok(()) => (200, Value::Null),
            Err(LedgerWriteError::WatchChanged | LedgerWriteError::HistoryChanged) => {
                (409, json!("watch_revision_changed"))
            }
            Err(LedgerWriteError::WatchMissing) => (404, json!("not_found")),
            Err(LedgerWriteError::Invalid(_)) => (400, json!("invalid_input")),
            Err(error) => panic!("{}: {error}", stage["label"]),
        };
        assert_eq!(json!(status), stage["status"], "{}", stage["label"]);
        assert_eq!(code, stage["code"], "{}", stage["label"]);
        let actual = reader
            .snapshot()
            .unwrap()
            .watchlist
            .into_iter()
            .find(|row| row["id"] == watch_id)
            .unwrap();
        if input["stopLossSale"] == true && status == 200 {
            let stopped_at =
                DateTime::parse_from_rfc3339(actual["lastStopLossAt"].as_str().unwrap()).unwrap();
            let date = |value: &Value| value.as_str().unwrap().parse::<NaiveDate>().unwrap();
            for case in expected["cooldown"].as_array().unwrap() {
                let dates = case["verifiedDates"].as_array().unwrap().iter().map(date);
                let cooling = chandelier_stop_cooling(
                    Some(stopped_at),
                    Some(date(&case["finalizedDate"])),
                    dates,
                );
                assert_eq!(json!(cooling), case["active"], "{}", case["finalizedDate"]);
            }
        }
        assert_eq!(
            compare(Value::Object(actual)),
            compare(stage["row"].clone()),
            "{}",
            stage["label"]
        );
    }
}

#[test]
fn reads_node_watchlist_history_and_deliveries_without_changing_the_database() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("finsoft.sqlite");
    let expected = seed_node_ledger(&path);
    assert_eq!(expected["watchlist"].as_array().unwrap().len(), 2);
    assert_eq!(expected["watchlist"][0]["positionStatus"], "holding");
    assert_eq!(expected["watchlist"][0]["decisionRevision"], 1);
    assert_eq!(expected["signalHistory"][0]["price"], 11.1);
    assert_eq!(expected["latestSignals"][0]["price"], 11.23);
    assert_eq!(expected["signalDeliveries"][0]["channel"], "bark");
    let before = fs::read(&path).unwrap();
    let mut ledger = LedgerReader::open(&path).unwrap();
    let actual = serde_json::to_value(ledger.snapshot().unwrap()).unwrap();
    assert_eq!(
        normalized_json_numbers(actual),
        normalized_json_numbers(expected)
    );
    drop(ledger);
    assert_eq!(fs::read(&path).unwrap(), before);
}

#[test]
fn missing_or_uninitialized_files_do_not_turn_into_empty_valid_ledgers() {
    let directory = tempfile::tempdir().unwrap();
    let missing = directory.path().join("missing.sqlite");
    assert!(LedgerReader::open(&missing).is_err());
    assert!(LedgerWriter::open_existing(&missing).is_err());
    assert!(!missing.exists());

    let uninitialized = directory.path().join("empty.sqlite");
    rusqlite::Connection::open(&uninitialized)
        .unwrap()
        .close()
        .unwrap();
    let mut reader = LedgerReader::open(&uninitialized).unwrap();
    assert!(reader.snapshot().is_err());
}

#[test]
fn a_new_watch_and_position_transitions_match_rows_written_by_node() {
    let node_dir = tempfile::tempdir().unwrap();
    let rust_dir = tempfile::tempdir().unwrap();
    let node_db = node_dir.path().join("finsoft.sqlite");
    let rust_db = rust_dir.path().join("finsoft.sqlite");
    seed_node_ledger(&node_db);
    fs::copy(&node_db, &rust_db).unwrap();
    let expected = node_ledger(
        &node_db,
        r#"
import { normalizeSymbol } from './src/input.js';
import { FinancialStore } from './src/store.js';

const store = new FinancialStore(process.argv[1]);
try {
  const flat = store.saveWatchItem({ ...normalizeSymbol('SH600519'), name:'贵州茅台', preferredStrategy:'atr_vol_trend',
    targetBuyPrice:1350, targetSellPrice:1500, stopLossPrice:1260 });
  const opened = store.openInitialStockPosition(flat.id, { expectedRevision:flat.decisionRevision, costPrice:1370.25, holdingShares:300 });
  const reduced = store.updateWatchPosition(flat.id, { expectedRevision:opened.decisionRevision, positionStatus:'holding', holdingShares:200, trimmedOnce:true });
  const basis = store.updateWatchPosition(flat.id, { expectedRevision:reduced.decisionRevision, positionStatus:'holding',
    costPrice:1368, holdingShares:200, confirmCurrentBasis:true });
  const sold = store.updateWatchPosition(flat.id, { expectedRevision:basis.decisionRevision, positionStatus:'sold_watch',
    lastSellPrice:1300, stopLossSale:true });
  const soldBasis = store.updateWatchPosition(flat.id, { expectedRevision:sold.decisionRevision, positionStatus:'sold_watch',
    lastSellPrice:1315, confirmCurrentBasis:true });
  process.stdout.write(JSON.stringify({ stages:[flat, opened, reduced, basis, sold, soldBasis], openedAt:Date.parse(opened.positionOpenedAt),
    reducedAt:Date.parse(JSON.parse(reduced.stopInputSnapshot).mutatedAt), basisAt:Date.parse(basis.positionBasisAt),
    soldAt:Date.parse(sold.lastSellAt), soldBasisAt:Date.parse(soldBasis.lastSellAt) }));
} finally {
  store.close();
}
"#,
    );
    let stages = expected["stages"].as_array().unwrap();
    let watch: WatchInsert = serde_json::from_value(stages[0].clone()).unwrap();
    let mut writer = LedgerWriter::open_existing(&rust_db).unwrap();
    let mut reader = LedgerReader::open(&rust_db).unwrap();
    writer.insert_watch(&watch).unwrap();
    assert!(writer.insert_watch(&watch).is_err());
    let actual = |reader: &mut LedgerReader| {
        let row = reader
            .snapshot()
            .unwrap()
            .watchlist
            .into_iter()
            .find(|row| row["id"] == watch.id)
            .unwrap();
        normalized_json_numbers(Value::Object(row))
    };
    assert_eq!(
        actual(&mut reader),
        normalized_json_numbers(stages[0].clone())
    );
    assert_eq!(stages[1]["lockedShares"], 300);
    assert_eq!(stages[2]["lockedShares"], 200);
    assert!(stages[3]["positionBasisAt"].is_string());
    assert!(stages[3]["targetBuyPrice"].is_null());
    assert!(stages[4]["lastStopLossAt"].is_string());
    let opening = WatchVersion {
        id: watch.id.clone(),
        revision: 0,
    };
    let opened_at = expected["openedAt"].as_i64().unwrap();
    writer
        .open_initial_stock_position(&opening, 1370.25, 300, opened_at)
        .unwrap();
    assert_eq!(
        actual(&mut reader),
        normalized_json_numbers(stages[1].clone())
    );
    assert!(matches!(
        writer.open_initial_stock_position(&opening, 1370.25, 300, opened_at),
        Err(LedgerWriteError::WatchChanged)
    ));
    let retry = WatchVersion {
        revision: 1,
        ..opening
    };
    assert!(matches!(
        writer.open_initial_stock_position(&retry, 1370.25, 300, opened_at),
        Err(LedgerWriteError::InitialPositionUnavailable)
    ));
    let comparison = |mut value: Value| {
        if let Some(snapshot) = value.get_mut("stopInputSnapshot")
            && let Some(raw) = snapshot.as_str()
        {
            *snapshot = serde_json::from_str(raw).unwrap();
        }
        normalized_json_numbers(value)
    };
    for (stage, pair) in stages.windows(2).enumerate().skip(1) {
        let version = WatchVersion {
            id: watch.id.clone(),
            revision: pair[0]["decisionRevision"].as_i64().unwrap(),
        };
        let operation = |writer: &mut LedgerWriter| {
            let confirmation = |price, holding_shares| BasisConfirmation {
                price,
                holding_shares,
                trimmed_once: None,
                rebase_date: None,
                break_key: None,
            };
            match stage {
                1 => writer.reduce_position(
                    &version,
                    200,
                    Some(true),
                    TradingCosts::default(),
                    expected["reducedAt"].as_i64().unwrap(),
                ),
                2 => writer.confirm_position_basis(
                    &version,
                    confirmation(1368.0, Some(200)),
                    expected["basisAt"].as_i64().unwrap(),
                ),
                3 => writer.record_position_sale(
                    &version,
                    1300.0,
                    SaleReason::ChandelierStop,
                    expected["soldAt"].as_i64().unwrap(),
                ),
                4 => writer.confirm_position_basis(
                    &version,
                    confirmation(1315.0, None),
                    expected["soldBasisAt"].as_i64().unwrap(),
                ),
                _ => unreachable!("fixture stage"),
            }
        };
        operation(&mut writer).unwrap();
        assert!(matches!(
            operation(&mut writer),
            Err(LedgerWriteError::WatchChanged)
        ));
        assert_eq!(comparison(actual(&mut reader)), comparison(pair[1].clone()));
    }
    drop(reader);
    drop(writer);
    let reopened = node_ledger(
        &rust_db,
        r#"
import { FinancialStore } from './src/store.js';
const store = new FinancialStore(process.argv[1]);
try {
  process.stdout.write(JSON.stringify(store.findWatchBySecid('1.600519')));
} finally {
  store.close();
}
"#,
    );
    assert_eq!(
        normalized_json_numbers(reopened),
        normalized_json_numbers(stages[5].clone())
    );
}

#[test]
fn ordinary_sale_keeps_existing_cooldown_date_and_strategy_guard_leaves_ledger_intact() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("finsoft.sqlite");
    let baseline = seed_node_ledger(&path);
    let mut watch = WatchVersion {
        id: baseline["watchlist"][0]["id"].as_str().unwrap().to_owned(),
        revision: 1,
    };
    let db = rusqlite::Connection::open(&path).unwrap();
    let former_stop = "2026-12-11T06:00:00.000Z";
    db.execute("UPDATE watchlist SET preferredStrategy='auto', lastStopLossAt=?, stopEffectivePrice=9.9, targetSellPrice=14 WHERE id=?",
        rusqlite::params![former_stop, watch.id]).unwrap();
    let mut writer = LedgerWriter::open_existing(&path).unwrap();
    let mut reader = LedgerReader::open(&path).unwrap();
    let before = reader.snapshot().unwrap().watchlist.remove(0);
    let at = chrono::DateTime::parse_from_rfc3339("2026-12-15T14:30:00+08:00")
        .unwrap()
        .timestamp_millis();
    assert!(matches!(
        writer.record_position_sale(&watch, 11.15, SaleReason::ChandelierStop, at),
        Err(LedgerWriteError::Invalid(_))
    ));
    assert_eq!(reader.snapshot().unwrap().watchlist[0], before);
    writer
        .record_position_sale(&watch, 11.15, SaleReason::Ordinary, at)
        .unwrap();
    let after = reader.snapshot().unwrap().watchlist.remove(0);
    assert_eq!(after["lastSellAt"], "2026-12-15T06:30:00.000Z");
    assert_eq!(after["lastStopLossAt"], former_stop);
    assert_eq!(after["targetSellPrice"], 14.0);
    assert_eq!(after["positionStatus"], "sold_watch");
    for field in [
        "holdingShares",
        "lockedShares",
        "stopEffectivePrice",
        "stopInputSnapshot",
    ] {
        assert!(after[field].is_null(), "{field}");
    }
    watch.revision += 1;
    assert!(matches!(
        writer.record_position_sale(&watch, 11.15, SaleReason::Ordinary, at),
        Err(LedgerWriteError::Invalid(_))
    ));
    assert_eq!(reader.snapshot().unwrap().watchlist[0], after);
}

#[test]
fn reduction_and_basis_confirmation_keep_today_locked_shares_and_check_corporate_action() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("finsoft.sqlite");
    let baseline = seed_node_ledger(&path);
    let mut watch = WatchVersion {
        id: baseline["watchlist"][0]["id"].as_str().unwrap().to_owned(),
        revision: 1,
    };
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute(
        "UPDATE watchlist SET positionOpenedAt='2026-12-14T02:30:00.000Z', lockedShares=100,
        lockedSharesDate='2026-12-15', peakPrice=12, targetSellPrice=14, stopEffectivePrice=9.9,
        pendingValuationRebaseDate='2026-12-15', stopInputSnapshot=? WHERE id=?",
        rusqlite::params![
            r#"{"anchoredInitStopPrice":9.75,"mutatedAt":"2026-12-15T02:31:00.000Z"}"#,
            watch.id
        ],
    )
    .unwrap();
    let history = json!({"lastStockRebaseDate":"2026-12-15","lastPriceBasisBreak":{"date":"2026-12-15","key":"2026-12-15:current"}});
    db.execute("INSERT INTO market_daily_history (symbol,valid,sourceDomain,snapshot) VALUES ('sh600000',1,'gateway',?)",
        [history.to_string()]).unwrap();
    let mut writer = LedgerWriter::open_existing(&path).unwrap();
    let mut reader = LedgerReader::open(&path).unwrap();
    let at = chrono::DateTime::parse_from_rfc3339("2026-12-15T13:30:00+08:00")
        .unwrap()
        .timestamp_millis();
    writer
        .reduce_position(
            &watch,
            200,
            Some(true),
            TradingCosts {
                min_commission: 0.0,
                ..TradingCosts::default()
            },
            at,
        )
        .unwrap();
    let current = reader.snapshot().unwrap().watchlist.remove(0);
    assert_eq!(current["lockedShares"], 100);
    assert_eq!(current["stopEffectivePrice"], 9.9);
    let inputs: Value =
        serde_json::from_str(current["stopInputSnapshot"].as_str().unwrap()).unwrap();
    assert_eq!(inputs["anchoredInitStopPrice"], 9.75);
    assert_eq!(inputs["holdingShares"].as_f64(), Some(200.0));
    assert_eq!(inputs["minCommission"], 0.0);
    watch.revision += 1;
    let request = |key, holding_shares| BasisConfirmation {
        price: 8.5,
        holding_shares,
        trimmed_once: None,
        rebase_date: Some("2026-12-15"),
        break_key: Some(key),
    };
    assert!(matches!(
        writer.confirm_position_basis(&watch, request("2026-12-15:old", Some(240)), at),
        Err(LedgerWriteError::HistoryChanged)
    ));
    assert!(matches!(
        writer.confirm_position_basis(&watch, request("2026-12-15:current", None), at),
        Err(LedgerWriteError::Invalid(_))
    ));
    assert_eq!(reader.snapshot().unwrap().watchlist[0], current);
    writer
        .confirm_position_basis(&watch, request("2026-12-15:current", Some(240)), at)
        .unwrap();
    let changed = reader.snapshot().unwrap().watchlist.remove(0);
    assert_eq!(changed["holdingShares"], 240.0);
    assert!(changed["lockedShares"].is_null());
    assert_eq!(changed["positionOpenedAt"], current["positionOpenedAt"]);
    assert_eq!(changed["positionBasisBreakKey"], "2026-12-15:current");
    assert_eq!(changed["peakPrice"], 8.5);
    for field in [
        "targetSellPrice",
        "stopEffectivePrice",
        "stopInputSnapshot",
        "pendingValuationRebaseDate",
    ] {
        assert!(changed[field].is_null(), "{field}");
    }
}

#[test]
fn a_stale_market_revision_or_scanner_peak_cannot_be_overwritten() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("finsoft.sqlite");
    let baseline = seed_node_ledger(&path);
    let stock = &baseline["watchlist"][0];
    let watch = WatchVersion {
        id: stock["id"].as_str().unwrap().to_owned(),
        revision: stock["decisionRevision"].as_i64().unwrap(),
    };
    let previous: PositionWrite = serde_json::from_value(stock.clone()).unwrap();
    let mut proposed = previous.clone();
    proposed.position_basis_at = Some("2026-12-15T06:20:00.000Z".to_owned());
    let mut writer = LedgerWriter::open_existing(&path).unwrap();
    let mut reader = LedgerReader::open(&path).unwrap();
    let db = rusqlite::Connection::open(&path).unwrap();
    let evidence = BasisHistoryVersion {
        source_domain: "gateway".to_owned(),
        valid: true,
        price_revision: Some(9),
        last_date: Some("2026-12-14".to_owned()),
        last_stock_rebase_date: None,
    };
    db.execute("INSERT INTO market_daily_history (symbol,valid,sourceDomain,snapshot) VALUES ('sh600000',1,'gateway',?)",
        [json!({"priceRevision":9,"raw":[{"date":"2026-12-14"}]}).to_string()]).unwrap();
    assert!(matches!(
        writer.save_position(
            &proposed,
            PositionExpectation {
                watch: &watch,
                previous: &previous,
                basis: BasisExpectation::Preserve,
            }
        ),
        Err(LedgerWriteError::Invalid(_))
    ));

    db.execute(
        "UPDATE market_daily_history SET snapshot=json_set(snapshot,'$.priceRevision',10)",
        [],
    )
    .unwrap();
    let expected = |basis| PositionExpectation {
        watch: &watch,
        previous: &previous,
        basis,
    };
    assert!(matches!(
        writer.save_position(
            &proposed,
            expected(BasisExpectation::Verify(Some(&evidence)))
        ),
        Err(LedgerWriteError::HistoryChanged)
    ));
    db.execute(
        "UPDATE watchlist SET peakPrice=11.45 WHERE id=?",
        [&watch.id],
    )
    .unwrap();
    let new_evidence = BasisHistoryVersion {
        price_revision: Some(10),
        ..evidence.clone()
    };
    assert!(matches!(
        writer.save_position(
            &proposed,
            expected(BasisExpectation::Verify(Some(&new_evidence)))
        ),
        Err(LedgerWriteError::WatchChanged)
    ));
    let row = reader.snapshot().unwrap().watchlist.remove(0);
    assert_eq!(row["peakPrice"], 11.45);
    assert_eq!(row["decisionRevision"], watch.revision);
    assert!(row["positionBasisAt"].is_null());
    let previous: PositionWrite = serde_json::from_value(Value::Object(row)).unwrap();
    let proposed = PositionWrite {
        position_basis_at: proposed.position_basis_at,
        ..previous.clone()
    };
    writer
        .save_position(
            &proposed,
            PositionExpectation {
                watch: &watch,
                previous: &previous,
                basis: BasisExpectation::Verify(Some(&new_evidence)),
            },
        )
        .unwrap();
    let row = reader.snapshot().unwrap().watchlist.remove(0);
    assert_eq!(row["peakPrice"], 11.45);
    assert_eq!(row["positionBasisAt"], "2026-12-15T06:20:00.000Z");
    assert_eq!(row["decisionRevision"], watch.revision + 1);
}

#[test]
fn signal_archive_snapshot_and_delivery_have_atomic_conflict_guards() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("finsoft.sqlite");
    let baseline = seed_node_ledger(&path);
    let watch = WatchVersion {
        id: baseline["watchlist"][0]["id"].as_str().unwrap().to_owned(),
        revision: 1,
    };
    let latest = &baseline["latestSignals"][0];
    let previous = SnapshotVersion {
        id: latest["signalId"].as_str().unwrap().to_owned(),
        captured_at: latest["capturedAt"].as_str().unwrap().to_owned(),
    };
    let mut signal = SignalWrite {
        id: "rust-event".to_owned(),
        target_key: "1.600000".to_owned(),
        target_name: "浦发银行".to_owned(),
        target_kind: "stock".to_owned(),
        captured_at: "2026-12-15T07:14:00.000Z".to_owned(),
        price: Some(11.35),
        pct_change: Some(2.1),
        score: 68,
        action: "buy".to_owned(),
        action_label: "买入".to_owned(),
        confidence: 70,
        dimensions: json!({"trend": 60}),
        reasons: vec!["确认成交".to_owned()],
        risks: vec![],
        levels: json!({"decisionRevision": watch.revision, "watchId": watch.id})
            .as_object()
            .unwrap()
            .clone(),
        short_term: None,
    };
    let mut writer = LedgerWriter::open_existing(&path).unwrap();
    let mut reader = LedgerReader::open(&path).unwrap();
    let outdated = WatchVersion {
        revision: 0,
        ..watch.clone()
    };
    assert!(matches!(
        writer.save_signal(
            &signal,
            SignalExpectation {
                watch: Some(&outdated),
                snapshot: Some(&previous)
            },
            true
        ),
        Err(LedgerWriteError::WatchChanged)
    ));
    writer
        .save_signal(
            &signal,
            SignalExpectation {
                watch: Some(&watch),
                snapshot: Some(&previous),
            },
            true,
        )
        .unwrap();
    let archived = SnapshotVersion {
        id: signal.id.clone(),
        captured_at: signal.captured_at.clone(),
    };
    let prior_book = reader.snapshot().unwrap().watchlist;
    let collision = writer.record_target_scan(&watch, |_| {
        Ok((
            (),
            finsoft_storage::TargetScanWrite {
                signal: Some(signal.clone()),
                archive: true,
                pause: None,
                protection: finsoft_storage::HoldingScanWrite {
                    peak: Some(finsoft_core::holding_protection::HoldingPeak {
                        price: Some(11.35),
                        entry_day: Some(10.45),
                        manual: None,
                        needs_review: false,
                    }),
                    checkpoint: Some(finsoft_core::holding_protection::ChandelierCheckpoint {
                        stop_init_price: Some(9.2),
                        stop_effective_price: Some(10.8),
                        stop_stage: Some("chandelier".into()),
                        ..Default::default()
                    }),
                },
            },
        ))
    });
    assert!(matches!(collision, Err(LedgerWriteError::SnapshotChanged)));
    assert_eq!(reader.snapshot().unwrap().watchlist, prior_book);
    assert!(matches!(
        writer.save_signal(
            &signal,
            SignalExpectation {
                watch: Some(&watch),
                snapshot: Some(&previous)
            },
            false
        ),
        Err(LedgerWriteError::SnapshotChanged)
    ));
    signal.id = "snapshot-only".to_owned();
    signal.captured_at = "2026-12-15T07:15:00.000Z".to_owned();
    signal.price = Some(11.38);
    writer
        .save_signal(
            &signal,
            SignalExpectation {
                watch: Some(&watch),
                snapshot: Some(&archived),
            },
            false,
        )
        .unwrap();
    let at = 1797312600000;
    let current = SnapshotVersion {
        id: signal.id.clone(),
        captured_at: signal.captured_at.clone(),
    };
    let expired = SnapshotVersion {
        id: signal.id.clone(),
        captured_at: archived.captured_at.clone(),
    };
    assert!(matches!(
        writer.record_delivery(&expired, "已送达", &["bark"], at),
        Err(LedgerWriteError::SignalMissing)
    ));
    writer
        .record_delivery(&current, "部分送达", &["bark"], at)
        .unwrap();
    writer
        .record_delivery(&current, "部分送达", &["bark"], at + 50_000)
        .unwrap();
    let state = reader.snapshot().unwrap();
    assert_eq!(state.latest_signals[0]["signalId"], signal.id);
    assert_eq!(state.latest_signals[0]["emailStatus"], "部分送达");
    assert_eq!(state.signal_history.len(), 3);
    assert_eq!(state.signal_history[0]["id"], signal.id);
    let receipts: Vec<_> = state
        .signal_deliveries
        .iter()
        .filter(|row| row["signalId"] == signal.id)
        .collect();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0]["deliveredAt"], at);
    assert!(matches!(
        writer.record_delivery(
            &SnapshotVersion {
                id: "missing".to_owned(),
                captured_at: signal.captured_at.clone()
            },
            "已送达",
            &["bark"],
            at
        ),
        Err(LedgerWriteError::SignalMissing)
    ));

    let fault = rusqlite::Connection::open(&path).unwrap();
    fault.execute_batch("CREATE TRIGGER reject_snapshot BEFORE INSERT ON latest_target_snapshots BEGIN SELECT RAISE(ABORT,'fixture rejection'); END;").unwrap();
    let current = SnapshotVersion {
        id: signal.id.clone(),
        captured_at: signal.captured_at.clone(),
    };
    signal.id = "rejected-event".to_owned();
    signal.captured_at = "2026-12-15T07:16:00.000Z".to_owned();
    assert!(
        writer
            .save_signal(
                &signal,
                SignalExpectation {
                    watch: Some(&watch),
                    snapshot: Some(&current)
                },
                true
            )
            .is_err()
    );
    let after = reader.snapshot().unwrap();
    assert_eq!(after.latest_signals, state.latest_signals);
    assert_eq!(after.signal_history, state.signal_history);
    assert_eq!(after.signal_deliveries, state.signal_deliveries);
}

#[test]
fn migrates_missing_legacy_strategy_column_and_retired_strategies_like_node() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("legacy.sqlite");
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(
        "CREATE TABLE watchlist (
            id TEXT PRIMARY KEY,
            secid TEXT NOT NULL UNIQUE,
            preferredStrategy TEXT NOT NULL DEFAULT 'auto',
            positionStatus TEXT NOT NULL DEFAULT 'flat',
            decisionRevision INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE alert_state (
            targetKey TEXT NOT NULL,
            channel TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (targetKey, channel)
         );
         INSERT INTO watchlist (id,secid,preferredStrategy,positionStatus,decisionRevision)
         VALUES ('w1','0.300627','adaptive_short','holding',3),
                ('w2','1.512710','rsrs','flat',1),
                ('w3','1.601319','atr_vol_trend','holding',2);
         INSERT INTO alert_state (targetKey,channel) VALUES ('0.300627','bark'),('1.512710','smtp'),('1.601319','bark');",
    )
    .unwrap();
    drop(conn);

    let mut writer = LedgerWriter::open_existing(&path).unwrap();
    let migrated = writer.migrate_retired_watchlist_strategies().unwrap();
    assert_eq!(migrated, 2);
    // 幂等二次调用不再改动
    assert_eq!(writer.migrate_retired_watchlist_strategies().unwrap(), 0);
    drop(writer);

    let verify = rusqlite::Connection::open(&path).unwrap();
    let w1: (String, Option<String>, i64) = verify
        .query_row(
            "SELECT preferredStrategy,legacyStrategyMigrated,decisionRevision FROM watchlist WHERE id='w1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(w1, ("auto".into(), Some("adaptive_short".into()), 4));

    let w2: (String, Option<String>, i64) = verify
        .query_row(
            "SELECT preferredStrategy,legacyStrategyMigrated,decisionRevision FROM watchlist WHERE id='w2'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(w2, ("auto".into(), None, 2));

    let w3: (String, Option<String>, i64) = verify
        .query_row(
            "SELECT preferredStrategy,legacyStrategyMigrated,decisionRevision FROM watchlist WHERE id='w3'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(w3, ("atr_vol_trend".into(), None, 2));

    let left_alerts: i64 = verify
        .query_row("SELECT COUNT(*) FROM alert_state", [], |r| r.get(0))
        .unwrap();
    assert_eq!(left_alerts, 1);
}
