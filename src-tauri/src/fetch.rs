use std::collections::HashMap;
use std::sync::OnceLock;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use crate::models::{MetricF64, NewsItem, OhlcvData, StockData, StockInfo, TwFundamental};
use crate::providers::{
    extract_f64, extract_i64, make_client, opt_f64, opt_str,
    news::fetch_google_news,
    tpex::fetch_tpex_peratio,
    twse::fetch_twse_bwibbu,
    yahoo::{
        fetch_tw_business_summary, fetch_yahoo_quote_summary, fetch_yahoo_tw_store,
        get_yahoo_session,
    },
};

fn epoch_to_ymd(secs: u64) -> (u64, u64, u64) {
    let mut rem = secs / 86400; // days since 1970-01-01
    let mut y: u64 = 1970;
    loop {
        let days_in_year = if y % 4 == 0 && (y % 100 != 0 || y % 400 == 0) { 366 } else { 365 };
        if rem < days_in_year { break; }
        rem -= days_in_year;
        y += 1;
    }
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let months = if leap {
        [31u64,29,31,30,31,30,31,31,30,31,30,31]
    } else {
        [31u64,28,31,30,31,30,31,31,30,31,30,31]
    };
    let mut month: u64 = 1;
    for m in &months {
        if rem < *m { break; }
        rem -= m;
        month += 1;
    }
    (y, month, rem + 1)
}

/// 根據季報截止日 timestamp 計算財報期間 (例如 "2024Q2")、實際公告日 (None，待MOPS串接) 與最晚法定可用時間 available_at (例如 "2024-08-14")
fn quarter_info_from_ts(ts_opt: Option<i64>) -> (Option<String>, Option<String>, Option<String>) {
    if let Some(ts) = ts_opt {
        if ts > 0 {
            let (year, mon, _) = epoch_to_ymd(ts as u64);
            let (q_num, pub_mm_dd, pub_year_offset) = match mon {
                1..=3 => (1, "05-15", 0),
                4..=6 => (2, "08-14", 0),
                7..=9 => (3, "11-14", 0),
                _ => (4, "03-31", 1),
            };
            let period = format!("{}Q{}", year, q_num);
            let available_at = format!("{:04}-{}", year + pub_year_offset, pub_mm_dd);
            return (Some(period), None, Some(available_at));
        }
    }
    (None, None, None)
}

fn today_date_str() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    let (y, m, d) = epoch_to_ymd(secs);
    format!("{:04}-{:02}-{:02}", y, m, d)
}

fn today_market_close_str() -> String {
    format!("{}T13:30:00+08:00", today_date_str())
}

/// 取得目前 UTC 時間的 ISO-8601 字串 (用於 MetricF64.fetched_at)
fn now_utc() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let (year, mon, day) = epoch_to_ymd(secs);
    let rem_secs = secs % 86400;
    let hh = rem_secs / 3600;
    let mm = (rem_secs % 3600) / 60;
    let ss = rem_secs % 60;
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", year, mon, day, hh, mm, ss)
}

// ─── 台股代號中文名稱與市場後綴動態字典 ───────────────────────────────────────

struct TwStockDict {
    name_map: HashMap<String, String>,
    code_to_symbol: HashMap<String, String>,
}

fn populate_dict_from_json(dict: &mut TwStockDict, val: &Value) {
    if let Some(arr) = val.as_array() {
        for item in arr {
            let sym_opt = item.get("symbol").and_then(|v| v.as_str());
            let name_opt = item.get("name").and_then(|v| v.as_str());
            if let (Some(sym), Some(name)) = (sym_opt, name_opt) {
                let sym_up = sym.trim().to_uppercase();
                let pure = sym_up.split('.').next().unwrap_or(&sym_up).to_string();
                let name_clean = name.trim().to_string();
                dict.name_map.insert(sym_up.clone(), name_clean.clone());
                if !pure.is_empty() {
                    dict.name_map.entry(pure.clone()).or_insert(name_clean);
                    dict.code_to_symbol.entry(pure).or_insert(sym_up);
                }
            }
        }
    }
}

fn stock_dict_lock() -> &'static std::sync::RwLock<TwStockDict> {
    static STOCK_DICT: OnceLock<std::sync::RwLock<TwStockDict>> = OnceLock::new();
    STOCK_DICT.get_or_init(|| {
        let mut dict = TwStockDict {
            name_map: HashMap::new(),
            code_to_symbol: HashMap::new(),
        };
        if let Ok(default_val) = serde_json::from_str::<Value>(include_str!("../assets/taiwan_stocks.json")) {
            populate_dict_from_json(&mut dict, &default_val);
        }
        std::sync::RwLock::new(dict)
    })
}

fn refresh_stock_dict(val: &Value) {
    if let Ok(mut guard) = stock_dict_lock().write() {
        populate_dict_from_json(&mut guard, val);
    }
}

fn get_chinese_stock_name(symbol: &str) -> Option<String> {
    let clean = symbol.trim().to_uppercase();
    let pure = clean.split('.').next().unwrap_or(&clean);
    if let Ok(guard) = stock_dict_lock().read() {
        if let Some(n) = guard.name_map.get(&clean) {
            return Some(n.clone());
        }
        if let Some(n) = guard.name_map.get(pure) {
            return Some(n.clone());
        }
    }
    None
}

fn build_symbol_candidates(raw_symbol: &str) -> Vec<String> {
    let trimmed = raw_symbol.trim();
    if trimmed.starts_with('^') {
        return vec![trimmed.to_string()];
    }
    let upper = trimmed.to_uppercase();
    if !upper.contains('.') && upper.len() >= 4 && upper.len() <= 6 && upper.chars().any(|c| c.is_ascii_digit()) {
        let primary = stock_dict_lock()
            .read()
            .ok()
            .and_then(|g| g.code_to_symbol.get(&upper).cloned())
            .unwrap_or_else(|| format!("{}.TW", upper));
        let alt = if primary.ends_with(".TW") {
            format!("{}.TWO", upper)
        } else {
            format!("{}.TW", upper)
        };
        return vec![primary, alt];
    }
    if let Some(co_id) = upper.strip_suffix(".TW") {
        let mut cands = vec![upper.clone(), format!("{}.TWO", co_id)];
        if let Ok(g) = stock_dict_lock().read() {
            if let Some(known) = g.code_to_symbol.get(co_id) {
                if known != &cands[0] {
                    cands.swap(0, 1);
                }
            }
        }
        return cands;
    }
    if let Some(co_id) = upper.strip_suffix(".TWO") {
        return vec![upper.clone(), format!("{}.TW", co_id)];
    }
    vec![trimmed.to_string()]
}

// ─── 取得個股詳細財務報表 (損益表、資產負債表、現金流量表) ────────────────────

async fn fetch_finmind_detailed_fundamentals(symbol: &str, co_id: &str) -> Option<Value> {
    let client = make_client();
    let base_url = "https://api.finmindtrade.com/api/v4/data";
    let start_date = "2022-01-01";
    let inc_url = format!("{}?dataset=TaiwanStockFinancialStatements&data_id={}&start_date={}", base_url, co_id, start_date);
    let bal_url = format!("{}?dataset=TaiwanStockBalanceSheet&data_id={}&start_date={}", base_url, co_id, start_date);
    let cf_url = format!("{}?dataset=TaiwanStockCashFlowsStatement&data_id={}&start_date={}", base_url, co_id, start_date);

    let (inc_res, bal_res, cf_res) = tokio::join!(
        client.get(&inc_url).send(),
        client.get(&bal_url).send(),
        client.get(&cf_url).send()
    );

    let parse_dataset = |rows: Option<&Vec<Value>>| -> std::collections::BTreeMap<String, HashMap<String, f64>> {
        let mut by_date: std::collections::BTreeMap<String, HashMap<String, f64>> = std::collections::BTreeMap::new();
        if let Some(arr) = rows {
            for r in arr {
                if let (Some(d), Some(t), Some(v)) = (
                    r.get("date").and_then(|x| x.as_str()),
                    r.get("type").and_then(|x| x.as_str()),
                    r.get("value").and_then(|x| x.as_f64()),
                ) {
                    by_date.entry(d.to_string()).or_default().insert(t.to_string(), v);
                }
            }
        }
        by_date
    };

    let inc_json = match inc_res {
        Ok(r) => r.json::<Value>().await.ok(),
        Err(_) => None,
    };
    let bal_json = match bal_res {
        Ok(r) => r.json::<Value>().await.ok(),
        Err(_) => None,
    };
    let cf_json = match cf_res {
        Ok(r) => r.json::<Value>().await.ok(),
        Err(_) => None,
    };

    let inc_by_date = parse_dataset(inc_json.as_ref().and_then(|j| j.get("data")).and_then(|d| d.as_array()));
    let bal_by_date = parse_dataset(bal_json.as_ref().and_then(|j| j.get("data")).and_then(|d| d.as_array()));
    let cf_ytd_by_date = parse_dataset(cf_json.as_ref().and_then(|j| j.get("data")).and_then(|d| d.as_array()));

    if inc_by_date.is_empty() && bal_by_date.is_empty() && cf_ytd_by_date.is_empty() {
        return None;
    }

    let opt_str = |v: Option<f64>| -> Value {
        match v {
            Some(n) if !n.is_nan() => Value::String(format!("{}", n)),
            _ => Value::Null,
        }
    };

    let mut income_list = Vec::new();
    for (d, m) in inc_by_date.iter().rev() {
        let rev = m.get("Revenue").copied();
        let gp = m.get("GrossProfit").copied();
        let cost = m.get("CostOfGoodsSold").copied().or_else(|| match (rev, gp) {
            (Some(r), Some(g)) => Some(r - g),
            _ => None,
        });
        let op_exp = m.get("OperatingExpenses").copied();
        let op_inc = m.get("OperatingIncome").copied();
        let non_op = m.get("TotalNonoperatingIncomeAndExpense").or_else(|| m.get("OTHNOE")).copied();
        let pbt = m.get("PreTaxIncome").copied();
        let ni = m.get("IncomeAfterTaxes").or_else(|| m.get("EquityAttributableToOwnersOfParent")).copied();
        let tax = m.get("TAX").or_else(|| m.get("IncomeTaxExpense")).copied().or_else(|| match (pbt, ni) {
            (Some(p), Some(n)) => Some(p - n),
            _ => None,
        });
        income_list.push(serde_json::json!({
            "symbol": symbol,
            "date": format!("{}T00:00:00+08:00", d),
            "revenue": opt_str(rev),
            "costOfGoodsSold": opt_str(cost),
            "grossProfit": opt_str(gp),
            "rdExpenses": opt_str(m.get("ResearchAndDevelopmentExpenses").copied()),
            "sellingExpenses": opt_str(m.get("SellingExpenses").copied()),
            "adminExpenses": opt_str(m.get("AdministrativeExpenses").copied()),
            "operatingExpenses": opt_str(op_exp),
            "operatingProfit": opt_str(op_inc),
            "nonOperatingIncome": opt_str(non_op),
            "ebit": opt_str(pbt),
            "profitBeforeTax": opt_str(pbt),
            "incomeTaxExpense": opt_str(tax),
            "netIncome": opt_str(ni),
            "ownerParentProfit": opt_str(m.get("EquityAttributableToOwnersOfParent").copied()),
            "eps": opt_str(m.get("EPS").copied()),
        }));
    }

    let mut balance_list = Vec::new();
    for (d, m) in bal_by_date.iter().rev() {
        let sum_keys = |keys: &[&str]| -> Option<f64> {
            let mut s = 0.0;
            let mut found = false;
            for k in keys {
                if let Some(&v) = m.get(*k) {
                    s += v;
                    found = true;
                }
            }
            if found { Some(s) } else { None }
        };
        let st_inv = sum_keys(&[
            "CurrentFinancialAssetsAtFairvalueThroughProfitOrLoss",
            "FinancialAssetsAtFairvalueThroughOtherComprehensiveIncome",
            "FinancialAssetsAtAmortizedCost",
        ]);
        let ar = sum_keys(&[
            "AccountsReceivableNet",
            "NotesReceivableNet",
            "AccountsReceivableDuefromRelatedPartiesNet",
        ]);
        let ap = sum_keys(&["AccountsPayable", "AccountsPayableToRelatedParties"]);
        let st_debt = sum_keys(&[
            "ShortTermBorrowings",
            "ShortTermNotesAndBillsPayable",
            "LongTermLiabilitiesCurrentPortion",
            "CurrentFinancialLiabilitiesAtFairValueThroughProfitOrLoss",
        ]);
        let lt_debt = sum_keys(&["LongtermBorrowings", "BondsPayable"]).or_else(|| m.get("NoncurrentLiabilities").copied());

        balance_list.push(serde_json::json!({
            "symbol": symbol,
            "date": format!("{}T00:00:00+08:00", d),
            "cashAndEquivalents": opt_str(m.get("CashAndCashEquivalents").copied()),
            "shortTermInvestments": opt_str(st_inv),
            "accountsReceivable": opt_str(ar),
            "inventory": opt_str(m.get("Inventories").copied()),
            "currentAssets": opt_str(m.get("CurrentAssets").copied()),
            "propertyPlantEquipment": opt_str(m.get("PropertyPlantAndEquipment").copied()),
            "goodWill": opt_str(m.get("Goodwill").copied()),
            "intangibleAssets": opt_str(m.get("IntangibleAssets").copied()),
            "totalAssets": opt_str(m.get("TotalAssets").copied()),
            "accountsPayable": opt_str(ap),
            "shortTermDebt": opt_str(st_debt),
            "currentLiabilities": opt_str(m.get("CurrentLiabilities").copied()),
            "longTermLiabilities": opt_str(lt_debt),
            "nonCurrentLiabilities": opt_str(m.get("NoncurrentLiabilities").copied()),
            "totalLiabilities": opt_str(m.get("Liabilities").copied()),
            "equity": opt_str(m.get("Equity").or_else(|| m.get("EquityAttributableToOwnersOfParent")).copied()),
        }));
    }

    let cf_dates_asc: Vec<String> = cf_ytd_by_date.keys().cloned().collect();
    let mut cashflow_list = Vec::new();
    for i in (0..cf_dates_asc.len()).rev() {
        let d = &cf_dates_asc[i];
        let yr = &d[..4.min(d.len())];
        let is_q1 = d.contains("-03-") || d.contains("-01-") || d.contains("-02-");
        let prev_d = if !is_q1 && i > 0 && cf_dates_asc[i - 1].starts_with(yr) {
            Some(&cf_dates_asc[i - 1])
        } else {
            None
        };
        let cur = &cf_ytd_by_date[d];
        let prev = prev_d.and_then(|pd| cf_ytd_by_date.get(pd));
        let diff = |k: &str| -> Option<f64> {
            let cv = *cur.get(k)?;
            if let Some(p) = prev {
                if let Some(&pv) = p.get(k) {
                    return Some(cv - pv);
                }
            }
            Some(cv)
        };
        let dep = diff("Depreciation");
        let amort = diff("AmortizationExpense");
        let da = match (dep, amort) {
            (Some(a), Some(b)) => Some(a + b),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        let ocf = diff("CashFlowsFromOperatingActivities").or_else(|| diff("NetCashInflowFromOperatingActivities"));
        let capex = diff("PropertyAndPlantAndEquipment");
        let icf = diff("CashProvidedByInvestingActivities");
        let fcf_val = diff("CashFlowsProvidedFromFinancingActivities");
        let net_cf = diff("CashBalancesIncrease");
        let free_cf = match (ocf, capex) {
            (Some(o), Some(c)) => Some(o + c),
            _ => match (ocf, icf) {
                (Some(o), Some(ic)) => Some(o + ic),
                _ => None,
            },
        };
        let ni = inc_by_date
            .get(d)
            .and_then(|im| im.get("IncomeAfterTaxes").or_else(|| im.get("EquityAttributableToOwnersOfParent")).copied())
            .or_else(|| diff("NetIncomeBeforeTax"));

        cashflow_list.push(serde_json::json!({
            "symbol": symbol,
            "date": format!("{}T00:00:00+08:00", d),
            "netIncome": opt_str(ni),
            "depreciation": opt_str(da),
            "amortization": opt_str(amort),
            "operatingCashFlow": opt_str(ocf),
            "capitalExpenditures": opt_str(capex),
            "investingCashFlow": opt_str(icf),
            "financingCashFlow": opt_str(fcf_val),
            "netCashFlow": opt_str(net_cf),
            "freeCashFlow": opt_str(free_cf),
        }));
    }

    let inc_key = format!("incomeStatement-{}-quarter-20--date", symbol);
    let cf_key = format!("cashFlowStatement-{}-quarter-20--date", symbol);
    let mut store = serde_json::Map::new();
    store.insert(inc_key, serde_json::json!({ "data": income_list }));
    store.insert("balanceSheet".to_string(), serde_json::json!({ "data": balance_list }));
    store.insert(cf_key, serde_json::json!({ "data": cashflow_list }));
    Some(Value::Object(store))
}

#[tauri::command]
pub async fn fetch_detailed_fundamentals(symbol: String) -> Result<Value, String> {
    let co_id = symbol.split('.').next().unwrap_or(&symbol).to_string();
    let is_tw = symbol.ends_with(".TW") || symbol.ends_with(".TWO") || co_id.chars().all(|c| c.is_ascii_digit());

    if is_tw {
        let (inc_store, bal_store, cf_store) = tokio::join!(
            fetch_yahoo_tw_store(&co_id, "income-statement"),
            fetch_yahoo_tw_store(&co_id, "balance-sheet"),
            fetch_yahoo_tw_store(&co_id, "cash-flow-statement")
        );

        let mut merged_store = serde_json::Map::new();
        let mut has_populated_data = false;

        for store_opt in [inc_store, bal_store, cf_store] {
            if let Some(store) = store_opt {
                if let Some(obj) = store.as_object() {
                    for (k, v) in obj {
                        let is_new_val_populated = v.get("data")
                            .and_then(|d| d.as_array())
                            .map(|arr| !arr.is_empty())
                            .unwrap_or(false);
                        if is_new_val_populated {
                            has_populated_data = true;
                        }
                        let is_existing_val_populated = merged_store.get(k)
                            .and_then(|d| d.get("data"))
                            .and_then(|d| d.as_array())
                            .map(|arr| !arr.is_empty())
                            .unwrap_or(false);

                        if is_new_val_populated || !is_existing_val_populated {
                            merged_store.insert(k.clone(), v.clone());
                        }
                    }
                }
            }
        }
        if has_populated_data {
            return Ok(Value::Object(merged_store));
        }

        if let Some(finmind_store) = fetch_finmind_detailed_fundamentals(&symbol, &co_id).await {
            return Ok(finmind_store);
        }
    }

    let client = make_client();
    let (cookie_value, crumb) = get_yahoo_session().await?;

    let modules = "incomeStatementHistory,incomeStatementHistoryQuarterly,balanceSheetHistory,balanceSheetHistoryQuarterly,cashflowStatementHistory,cashflowStatementHistoryQuarterly";
    let url = format!("https://query2.finance.yahoo.com/v10/finance/quoteSummary/{}?modules={}&crumb={}", symbol, modules, crumb);
    
    let summary_resp = client.get(&url).header("cookie", &cookie_value).send().await.map_err(|e| e.to_string())?;
    let summary_json = summary_resp.json::<Value>().await.map_err(|e| e.to_string())?;
    Ok(summary_json)
}

// ─── 取得個股 K 線資料 (Yahoo Finance) ────────────────────────────────────────

#[tauri::command]
pub async fn fetch_stock_data(symbol: String, range: String) -> Result<StockData, String> {
    let client = make_client();
    let candidates = build_symbol_candidates(&symbol);

    // ① 抓取歷史K線 (支援 .TW <-> .TWO 自動備援切換，涵蓋上市/上櫃/興櫃)
    let mut active_symbol = candidates.first().cloned().unwrap_or_else(|| symbol.trim().to_string());
    let mut chart_res_opt: Option<Value> = None;
    let mut last_err = String::from("查無此股票資料或代號錯誤");

    for cand in &candidates {
        let encoded_sym = if cand.starts_with('^') {
            format!("%5E{}", &cand[1..])
        } else {
            cand.clone()
        };
        let interval = if range == "1d" { "5m" } else { "1d" };
        let chart_url = format!(
            "https://query1.finance.yahoo.com/v8/finance/chart/{}?range={}&interval={}&includeAdjustedClose=true",
            encoded_sym, range, interval
        );

        match client.get(&chart_url).send().await {
            Ok(resp) => match resp.json::<Value>().await {
                Ok(json) => {
                    if !json["chart"]["result"][0].is_null() {
                        active_symbol = cand.clone();
                        chart_res_opt = Some(json);
                        break;
                    } else if let Some(desc) = json["chart"]["error"]["description"].as_str() {
                        last_err = desc.to_string();
                    }
                }
                Err(e) => {
                    last_err = format!("無法解析 Yahoo Finance K線 JSON: {}", e);
                }
            },
            Err(e) => {
                last_err = format!("無法連線 Yahoo Finance: {}", e);
            }
        }
    }

    let chart_res = chart_res_opt.ok_or_else(|| format!("Yahoo Finance 錯誤: {}", last_err))?;
    let result = &chart_res["chart"]["result"][0];
    let symbol = active_symbol;

    let timestamps = extract_i64(&result["timestamp"]);
    let quote = &result["indicators"]["quote"][0];
    let opens = extract_f64(&quote["open"]);
    let highs = extract_f64(&quote["high"]);
    let lows = extract_f64(&quote["low"]);
    let closes = extract_f64(&quote["close"]);
    let volumes = extract_f64(&quote["volume"]);

    let meta = &result["meta"];
    let valid_closes_vec: Vec<f64> = closes.iter().copied().filter(|c| !c.is_nan() && *c > 0.0).collect();
    let current_price = meta["regularMarketPrice"].as_f64().or_else(|| valid_closes_vec.last().copied());
    let previous_close = meta["previousClose"]
        .as_f64()
        .or_else(|| {
            if range != "1d" && valid_closes_vec.len() >= 2 {
                Some(valid_closes_vec[valid_closes_vec.len() - 2])
            } else {
                None
            }
        })
        .or_else(|| meta["chartPreviousClose"].as_f64());
    let mut long_name = meta.get("longName")
        .and_then(|v| v.as_str())
        .or_else(|| meta.get("shortName").and_then(|v| v.as_str()))
        .unwrap_or(&symbol)
        .to_string();

    if let Some(zh_name) = get_chinese_stock_name(&symbol) {
        long_name = zh_name;
    }

    // ② 抓取基本面 (使用 crumb 機制呼叫 quoteSummary)
    let mut info = StockInfo {
        symbol: symbol.clone(),
        name: long_name,
        sector: None,
        industry: None,
        current_price: current_price.map(|v| MetricF64::yahoo(v, &now_utc())),
        previous_close: previous_close.map(|v| MetricF64::yahoo(v, &now_utc())),
        pe: None,
        forward_pe: None,
        pb: None,
        dividend_yield: None,
        eps: None,
        roe: None,
        gross_margins: None,
        operating_margins: None,
        profit_margins: None,
        revenue_growth: None,
        earnings_growth: None,
        current_ratio: None,
        quick_ratio: None,
        debt_to_equity: None,
        free_cashflow: None,
        operating_cashflow: None,
        net_income: None,
        market_cap: None,
        long_business_summary: None,
    };

    if !symbol.starts_with('^') {
        if let Ok(json) = fetch_yahoo_quote_summary(&symbol).await {
            let qs = &json["quoteSummary"]["result"][0];
        if !qs.is_null() {
            let ap = &qs["assetProfile"];
            let fd = &qs["financialData"];
            let ks = &qs["defaultKeyStatistics"];
            let sd = &qs["summaryDetail"];
            let ts = now_utc();
            let today_dt = today_date_str();
            let today_close = today_market_close_str();

            // 解析最新財報季別時間戳 (Point-in-Time 財報期間、實際公告日、最晚法定可用日 available_at)
            let mrq_ts = ks.get("mostRecentQuarter")
                .and_then(|v| v.get("raw"))
                .and_then(|r| r.as_i64());
            let (fund_period, fund_published_at, fund_available_at) = quarter_info_from_ts(mrq_ts);

            info.sector = opt_str(&ap["sector"]);
            info.industry = opt_str(&ap["industry"]);
            info.long_business_summary = opt_str(&ap["longBusinessSummary"]);

            let pol_close = Some("market_close".to_string());
            let pol_statutory = Some("conservative_statutory_deadline".to_string());

            info.pe             = opt_f64(&sd["trailingPE"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some(today_dt.clone()), Some(today_close.clone()), Some(today_close.clone()), pol_close.clone(), &ts));
            info.forward_pe     = opt_f64(&ks["forwardPE"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some("預估下一年度".to_string()), None, None, None, &ts));
            info.pb             = opt_f64(&ks["priceToBook"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some(today_dt.clone()), Some(today_close.clone()), Some(today_close.clone()), pol_close.clone(), &ts));
            info.dividend_yield = opt_f64(&sd["dividendYield"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some(today_dt.clone()), Some(today_close.clone()), Some(today_close.clone()), pol_close.clone(), &ts));
            info.eps            = opt_f64(&ks["trailingEps"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts));
            info.market_cap     = opt_f64(&sd["marketCap"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some(today_dt.clone()), Some(today_close.clone()), Some(today_close.clone()), pol_close.clone(), &ts));

            info.roe               = opt_f64(&fd["returnOnEquity"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts));
            info.gross_margins     = opt_f64(&fd["grossMargins"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts));
            info.operating_margins = opt_f64(&fd["operatingMargins"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts));
            info.profit_margins    = opt_f64(&fd["profitMargins"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts));
            info.revenue_growth    = opt_f64(&fd["revenueGrowth"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts));
            info.earnings_growth   = opt_f64(&fd["earningsGrowth"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts));
            info.current_ratio     = opt_f64(&fd["currentRatio"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts));
            info.quick_ratio       = opt_f64(&fd["quickRatio"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts));
            info.debt_to_equity    = opt_f64(&fd["debtToEquity"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts));
            info.free_cashflow     = opt_f64(&fd["freeCashflow"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts));
            info.operating_cashflow= opt_f64(&fd["operatingCashflow"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts));

            if info.current_price.is_none() {
                info.current_price = opt_f64(&fd["currentPrice"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some(today_dt.clone()), Some(today_close.clone()), Some(today_close.clone()), pol_close.clone(), &ts));
            }
        }
    }
}

    // 補充台股官方估值 (PE/PB/殖利率) 與 Yahoo TW 最新季報 (例如 2026 Q3 搶先公告)
    let co_id = symbol.split('.').next().unwrap_or(&symbol);
    let symbol_upper = symbol.to_uppercase();
    if symbol_upper.ends_with(".TW") || symbol_upper.ends_with(".TWO") {
        if let Some(summary_tw) = fetch_tw_business_summary(&symbol_upper).await {
            info.long_business_summary = Some(summary_tw);
        }

        // 若 quoteSummary 尚未滾動至最新季報 (如 2026Q3)，檢查 Yahoo 奇摩股市損益表是否已率先公布 Q3
        let current_period = info.eps.as_ref().and_then(|m| m.period.clone()).unwrap_or_default();
        if !current_period.contains("Q3") {
            if let Some(store) = fetch_yahoo_tw_store(&symbol_upper, "income-statement").await {
                if let Some(obj) = store.as_object() {
                    if let Some((_, q_val)) = obj.iter().find(|(k, _)| k.starts_with("incomeStatement-") && k.contains("quarter")) {
                        if let Some(quarters) = q_val.get("data").and_then(|d| d.as_array()) {
                            if let Some(q0) = quarters.first() {
                                let q_date = q0.get("date").and_then(|d| d.as_str()).unwrap_or("");
                                if q_date.starts_with("2026-09") {
                                    let ts = now_utc();
                                    let p_q3 = Some("2026Q3".to_string());
                                    let avail_q3 = Some("2026-11-14".to_string());
                                    let pol_stat = Some("conservative_statutory_deadline".to_string());

                                    if quarters.len() >= 4 {
                                        let ttm_eps: f64 = quarters.iter().take(4).filter_map(|q| {
                                            q.get("eps").and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok())
                                        }).sum();
                                        if ttm_eps != 0.0 {
                                            info.eps = Some(MetricF64::yahoo_fundamental((ttm_eps * 100.0).round() / 100.0, p_q3.clone(), None, avail_q3.clone(), pol_stat.clone(), &ts));
                                        }
                                    }
                                    let parse_q_f64 = |field: &str| -> Option<f64> {
                                        q0.get(field).and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok())
                                    };
                                    if let Some(rev) = parse_q_f64("revenue") {
                                        if rev > 0.0 {
                                            if let Some(gp) = parse_q_f64("grossProfit") {
                                                info.gross_margins = Some(MetricF64::yahoo_fundamental(gp / rev, p_q3.clone(), None, avail_q3.clone(), pol_stat.clone(), &ts));
                                            }
                                            if let Some(op) = parse_q_f64("operatingProfit") {
                                                info.operating_margins = Some(MetricF64::yahoo_fundamental(op / rev, p_q3.clone(), None, avail_q3.clone(), pol_stat.clone(), &ts));
                                            }
                                            if let Some(ni) = parse_q_f64("ownerParentProfit").or_else(|| parse_q_f64("netIncome")) {
                                                info.profit_margins = Some(MetricF64::yahoo_fundamental(ni / rev, p_q3.clone(), None, avail_q3.clone(), pol_stat.clone(), &ts));
                                            }
                                        }
                                    }
                                    if quarters.len() >= 5 {
                                        let eps_now = parse_q_f64("eps");
                                        let eps_prev = quarters[4].get("eps").and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok());
                                        if let (Some(en), Some(ep)) = (eps_now, eps_prev) {
                                            if ep.abs() > 0.01 {
                                                info.earnings_growth = Some(MetricF64::yahoo_fundamental((en - ep) / ep.abs(), p_q3.clone(), None, avail_q3.clone(), pol_stat.clone(), &ts));
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if let Ok(tw_data) = fetch_tw_fundamentals().await {
            if let Some(fund) = tw_data.get(co_id) {
                let ts = now_utc();
                let today_dt = today_date_str();
                let today_close = today_market_close_str();
                // 判斷上市/上櫃決定 source
                let tw_src = if symbol_upper.ends_with(".TWO") { "TPEx" } else { "TWSE" };
                let make_tw_metric = |v: f64| MetricF64 {
                    value: v,
                    source: tw_src.to_string(),
                    period: Some(today_dt.clone()),
                    published_at: Some(today_close.clone()),
                    available_at: Some(today_close.clone()),
                    availability_policy: Some("market_close".to_string()),
                    fetched_at: ts.clone(),
                };
                if info.pe.is_none() {
                    info.pe = fund.pe.map(&make_tw_metric);
                }
                if info.pb.is_none() {
                    info.pb = fund.pb.map(&make_tw_metric);
                }
                if info.dividend_yield.is_none() {
                    info.dividend_yield = fund.yield_rate.map(&make_tw_metric);
                }
            }
        }
    }

    let ohlcv = OhlcvData {
        timestamp: timestamps,
        open: opens,
        high: highs,
        low: lows,
        close: closes,
        volume: volumes,
    };

    Ok(StockData { ohlcv, info })
}

// ─── 取得個股基本資訊 ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn fetch_stock_info(symbol: String) -> Result<StockInfo, String> {
    let summary_json = fetch_yahoo_quote_summary(&symbol).await?;
    let qs = &summary_json["quoteSummary"]["result"][0];
    if qs.is_null() {
        return Err(format!("找不到股票基本資訊: {}", symbol));
    }

    let ap = &qs["assetProfile"];
    let fd = &qs["financialData"];
    let ks = &qs["defaultKeyStatistics"];
    let sd = &qs["summaryDetail"];

    let mut name = symbol.clone();
    if let Some(zh_name) = get_chinese_stock_name(&symbol) {
        name = zh_name;
    }

    let ts = now_utc();
    let today_dt = today_date_str();
    let today_close = today_market_close_str();

    let mrq_ts = ks.get("mostRecentQuarter")
        .and_then(|v| v.get("raw"))
        .and_then(|r| r.as_i64());
    let (fund_period, fund_published_at, fund_available_at) = quarter_info_from_ts(mrq_ts);
    let pol_close = Some("market_close".to_string());
    let pol_statutory = Some("conservative_statutory_deadline".to_string());

    let mut info = StockInfo {
        symbol: symbol.clone(),
        name,
        sector: opt_str(&ap["sector"]),
        industry: opt_str(&ap["industry"]),
        current_price:      opt_f64(&fd["currentPrice"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some(today_dt.clone()), Some(today_close.clone()), Some(today_close.clone()), pol_close.clone(), &ts)),
        previous_close:     opt_f64(&sd["previousClose"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some(today_dt.clone()), Some(today_close.clone()), Some(today_close.clone()), pol_close.clone(), &ts)),
        pe:                 opt_f64(&sd["trailingPE"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some(today_dt.clone()), Some(today_close.clone()), Some(today_close.clone()), pol_close.clone(), &ts)),
        forward_pe:         opt_f64(&ks["forwardPE"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some("預估下一年度".to_string()), None, None, None, &ts)),
        pb:                 opt_f64(&ks["priceToBook"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some(today_dt.clone()), Some(today_close.clone()), Some(today_close.clone()), pol_close.clone(), &ts)),
        dividend_yield:     opt_f64(&sd["dividendYield"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some(today_dt.clone()), Some(today_close.clone()), Some(today_close.clone()), pol_close.clone(), &ts)),
        eps:                opt_f64(&ks["trailingEps"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts)),
        roe:                opt_f64(&fd["returnOnEquity"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts)),
        gross_margins:      opt_f64(&fd["grossMargins"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts)),
        operating_margins:  opt_f64(&fd["operatingMargins"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts)),
        profit_margins:     opt_f64(&fd["profitMargins"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts)),
        revenue_growth:     opt_f64(&fd["revenueGrowth"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts)),
        earnings_growth:    opt_f64(&fd["earningsGrowth"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts)),
        current_ratio:      opt_f64(&fd["currentRatio"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts)),
        quick_ratio:        opt_f64(&fd["quickRatio"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts)),
        debt_to_equity:     opt_f64(&fd["debtToEquity"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts)),
        free_cashflow:      opt_f64(&fd["freeCashflow"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts)),
        operating_cashflow: opt_f64(&fd["operatingCashflow"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, fund_period.clone(), fund_published_at.clone(), fund_available_at.clone(), pol_statutory.clone(), &ts)),
        net_income:         None,
        market_cap:         opt_f64(&sd["marketCap"]["raw"]).map(|v| MetricF64::yahoo_fundamental(v, Some(today_dt.clone()), Some(today_close.clone()), Some(today_close.clone()), pol_close.clone(), &ts)),
        long_business_summary: opt_str(&ap["longBusinessSummary"]),
    };

    if let Ok(tw_map) = fetch_tw_fundamentals().await {
        let co_id = symbol.split('.').next().unwrap_or(&symbol);
        if let Some(fund) = tw_map.get(co_id) {
            let ts2 = now_utc();
            let today_dt2 = today_date_str();
            let today_close2 = today_market_close_str();
            let tw_src = if symbol.to_uppercase().ends_with(".TWO") { "TPEx" } else { "TWSE" };
            let make_tw = |v: f64| MetricF64 {
                value: v,
                source: tw_src.to_string(),
                period: Some(today_dt2.clone()),
                published_at: Some(today_close2.clone()),
                available_at: Some(today_close2.clone()),
                availability_policy: Some("market_close".to_string()),
                fetched_at: ts2.clone(),
            };
            if fund.pe.is_some()         { info.pe             = fund.pe.map(&make_tw); }
            if fund.pb.is_some()         { info.pb             = fund.pb.map(&make_tw); }
            if fund.yield_rate.is_some() { info.dividend_yield = fund.yield_rate.map(&make_tw); }
        }
    }

    if info.long_business_summary.is_none() {
        let co_id = symbol.split('.').next().unwrap_or(&symbol);
        if let Some(summary) = fetch_tw_business_summary(co_id).await {
            info.long_business_summary = Some(summary);
        }
    }

    Ok(info)
}

// ─── 取得 TWSE / TPEx 官方估值快取 ──────────────────────────────────────────

static TW_FUNDAMENTALS_CACHE: OnceLock<std::sync::Mutex<Option<(std::time::Instant, HashMap<String, TwFundamental>)>>> = OnceLock::new();

#[tauri::command]
pub async fn fetch_tw_fundamentals() -> Result<HashMap<String, TwFundamental>, String> {
    let cache_mutex = TW_FUNDAMENTALS_CACHE.get_or_init(|| std::sync::Mutex::new(None));
    {
        if let Ok(guard) = cache_mutex.lock() {
            if let Some((fetched_at, ref data)) = *guard {
                if fetched_at.elapsed().as_secs() < 3600 {
                    return Ok(data.clone());
                }
            }
        }
    }

    let mut map = HashMap::new();

    // 1. TWSE 上市
    if let Ok(twse_map) = fetch_twse_bwibbu().await {
        map.extend(twse_map);
    }

    // 2. TPEx 上櫃
    if let Ok(tpex_map) = fetch_tpex_peratio().await {
        map.extend(tpex_map);
    }

    {
        if let Ok(mut cache) = cache_mutex.lock() {
            *cache = Some((std::time::Instant::now(), map.clone()));
        }
    }

    Ok(map)
}

// ─── 抓取相關新聞 ─────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn fetch_news(query: String) -> Result<Vec<NewsItem>, String> {
    fetch_google_news(&query).await
}

// ─── 批次抓取股票報價 ─────────────────────────────────────────────────────────

async fn fetch_single_stock_data_limited(client: &reqwest::Client, symbol: &str) -> Option<StockData> {
    let candidates = build_symbol_candidates(symbol);
    for cand in &candidates {
        let encoded_sym = if cand.starts_with('^') {
            format!("%5E{}", &cand[1..])
        } else {
            cand.clone()
        };
        let url = format!(
            "https://query1.finance.yahoo.com/v8/finance/chart/{}?range=5d&interval=1d",
            encoded_sym
        );
        if let Ok(resp) = client.get(&url).send().await {
            if let Ok(json) = resp.json::<Value>().await {
                let result = &json["chart"]["result"][0];
                if result.is_null() { continue; }

                let timestamps = extract_i64(&result["timestamp"]);
                let quote = &result["indicators"]["quote"][0];
                let opens = extract_f64(&quote["open"]);
                let highs = extract_f64(&quote["high"]);
                let lows = extract_f64(&quote["low"]);
                let closes = extract_f64(&quote["close"]);
                let volumes = extract_f64(&quote["volume"]);
                let meta = &result["meta"];
                let valid_closes_vec: Vec<f64> = closes.iter().copied().filter(|c| !c.is_nan() && *c > 0.0).collect();
                let current_price = meta["regularMarketPrice"].as_f64().or_else(|| valid_closes_vec.last().copied());
                let mut long_name = meta.get("longName")
                    .and_then(|v| v.as_str())
                    .or_else(|| meta.get("shortName").and_then(|v| v.as_str()))
                    .unwrap_or(cand)
                    .to_string();

                if let Some(zh_name) = get_chinese_stock_name(cand) {
                    long_name = zh_name;
                }
                let prev = meta["previousClose"]
                    .as_f64()
                    .or_else(|| {
                        if valid_closes_vec.len() >= 2 {
                            Some(valid_closes_vec[valid_closes_vec.len() - 2])
                        } else {
                            None
                        }
                    })
                    .or_else(|| meta["chartPreviousClose"].as_f64());

                let ohlcv = OhlcvData {
                    timestamp: timestamps,
                    open: opens,
                    high: highs,
                    low: lows,
                    close: closes,
                    volume: volumes,
                };

                let info = StockInfo {
                    symbol: cand.clone(),
                    name: long_name,
                    sector: None,
                    industry: None,
                    current_price:      current_price.map(|v| MetricF64::yahoo(v, &now_utc())),
                    previous_close:     prev.map(|v| MetricF64::yahoo(v, &now_utc())),
                    pe: None, forward_pe: None, pb: None, dividend_yield: None, eps: None,
                    roe: None, gross_margins: None, operating_margins: None, profit_margins: None,
                    revenue_growth: None, earnings_growth: None, current_ratio: None, quick_ratio: None,
                    debt_to_equity: None, free_cashflow: None, operating_cashflow: None,
                    net_income: None, market_cap: None, long_business_summary: None,
                };

                return Some(StockData { ohlcv, info });
            }
        }
    }
    None
}

#[tauri::command]
pub async fn fetch_batch_stock_data(symbols: Vec<String>) -> Result<Vec<StockData>, String> {
    use std::sync::Arc;
    let client = Arc::new(make_client());
    let semaphore = Arc::new(tokio::sync::Semaphore::new(8));
    let mut tasks = vec![];

    for symbol in symbols {
        let client = client.clone();
        let semaphore = semaphore.clone();
        tasks.push(tokio::spawn(async move {
            let _permit = semaphore.acquire().await.ok();
            fetch_single_stock_data_limited(&client, &symbol).await
        }));
    }

    let mut results = vec![];
    for task in tasks {
        if let Ok(Some(data)) = task.await {
            results.push(data);
        }
    }

    Ok(results)
}

#[tauri::command]
pub async fn fetch_batch_stock_data_full(symbols: Vec<String>, range: String) -> Result<Vec<StockData>, String> {
    use std::sync::Arc;
    let semaphore = Arc::new(tokio::sync::Semaphore::new(6));
    let mut tasks = vec![];

    let _ = fetch_tw_fundamentals().await;
    let _ = get_yahoo_session().await;

    for symbol in symbols {
        let semaphore = semaphore.clone();
        let r = range.clone();
        tasks.push(tokio::spawn(async move {
            let _permit = semaphore.acquire().await.ok();
            fetch_stock_data(symbol, r).await
        }));
    }

    let mut results = vec![];
    for task in tasks {
        if let Ok(Ok(data)) = task.await {
            results.push(data);
        }
    }

    Ok(results)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct MarketOverviewItem {
    pub symbol: String,
    pub price: f64,
    pub previous_close: f64,
    pub change: f64,
    pub change_pct: f64,
    pub high: f64,
    pub low: f64,
    pub open: f64,
    pub sparkline: Vec<f64>,
}

#[tauri::command]
pub async fn fetch_market_overview() -> Result<Vec<MarketOverviewItem>, String> {
    use std::sync::Arc;
    let client = Arc::new(make_client());
    let semaphore = Arc::new(tokio::sync::Semaphore::new(6));

    let symbols = vec![
        "^TWII", "^TWOII", "TSM", "EWT", "^GSPC", "^SOX", "^IXIC", "^DJI", "^VIX", "^TNX", "EEM",
        "^N225", "^KS11", "^HSI", "000001.SS", "^FTSE", "^GDAXI", "^FCHI",
    ];

    let mut tasks = vec![];
    for sym in symbols {
        let client = client.clone();
        let semaphore = semaphore.clone();
        let symbol = sym.to_string();

        tasks.push(tokio::spawn(async move {
            let _permit = semaphore.acquire().await.ok();
            let clean_symbol = symbol.trim();
            let encoded_sym = if clean_symbol.starts_with('^') {
                format!("%5E{}", &clean_symbol[1..])
            } else {
                clean_symbol.to_string()
            };
            let url = format!(
                "https://query1.finance.yahoo.com/v8/finance/chart/{}?range=1mo&interval=1d",
                encoded_sym
            );

            if let Ok(resp) = client.get(&url).send().await {
                if let Ok(json) = resp.json::<Value>().await {
                    if let Some(res) = json.get("chart").and_then(|c| c.get("result")).and_then(|r| r.get(0)) {
                        let meta = &res["meta"];
                        let quote = &res["indicators"]["quote"][0];
                        let raw_closes = extract_f64(&quote["close"]);
                        let raw_highs = extract_f64(&quote["high"]);
                        let raw_lows = extract_f64(&quote["low"]);
                        let raw_opens = extract_f64(&quote["open"]);

                        let valid_closes: Vec<f64> = raw_closes.into_iter().filter(|c| !c.is_nan() && *c > 0.0).collect();
                        let len = valid_closes.len();

                        let current_price = meta["regularMarketPrice"].as_f64()
                            .or_else(|| valid_closes.last().copied())
                            .unwrap_or(0.0);

                        let prev_close = meta["previousClose"].as_f64()
                            .or_else(|| if len >= 2 { Some(valid_closes[len - 2]) } else { None })
                            .or_else(|| meta["chartPreviousClose"].as_f64())
                            .unwrap_or(current_price);

                        let change = current_price - prev_close;
                        let change_pct = if prev_close > 0.0 { (change / prev_close) * 100.0 } else { 0.0 };

                        let high = raw_highs.into_iter().filter(|h| !h.is_nan() && *h > 0.0).last().unwrap_or(current_price);
                        let low = raw_lows.into_iter().filter(|l| !l.is_nan() && *l > 0.0).last().unwrap_or(current_price);
                        let open = raw_opens.into_iter().filter(|o| !o.is_nan() && *o > 0.0).last().unwrap_or(current_price);

                        let sparkline = if len > 10 {
                            valid_closes[len - 10..].to_vec()
                        } else {
                            valid_closes
                        };

                        return Some(MarketOverviewItem {
                            symbol,
                            price: current_price,
                            previous_close: prev_close,
                            change,
                            change_pct,
                            high,
                            low,
                            open,
                            sparkline,
                        });
                    }
                }
            }
            None
        }));
    }

    let mut results = vec![];
    for task in tasks {
        if let Ok(Some(item)) = task.await {
            results.push(item);
        }
    }

    Ok(results)
}

// ─── 股票清單取得與更新 ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_stock_list(app: tauri::AppHandle) -> Result<Value, String> {
    use tauri::Manager;
    let default_stocks: Value = serde_json::from_str(include_str!("../assets/taiwan_stocks.json"))
        .map_err(|e| format!("解析內建股票資料庫失敗: {}", e))?;

    let local_path = app.path().app_data_dir()
        .map(|p| p.join("taiwan_stocks.json"))
        .map_err(|e| e.to_string())?;

    if local_path.exists() {
        if let Ok(content) = std::fs::read_to_string(&local_path) {
            if let Ok(local_json) = serde_json::from_str::<Value>(&content) {
                if let (Some(local_arr), Some(def_arr)) = (local_json.as_array(), default_stocks.as_array()) {
                    let mut seen_codes = std::collections::HashSet::new();
                    let mut merged = Vec::with_capacity(local_arr.len().max(def_arr.len()));
                    for item in local_arr {
                        if let Some(sym) = item.get("symbol").and_then(|v| v.as_str()) {
                            let code = sym.split('.').next().unwrap_or(sym).to_uppercase();
                            if seen_codes.insert(code) {
                                merged.push(item.clone());
                            }
                        }
                    }
                    // 補齊內建清單中新增的興櫃/ETF/新股，避免舊版快取漏失
                    for item in def_arr {
                        if let Some(sym) = item.get("symbol").and_then(|v| v.as_str()) {
                            let code = sym.split('.').next().unwrap_or(sym).to_uppercase();
                            if seen_codes.insert(code) {
                                merged.push(item.clone());
                            }
                        }
                    }
                    let merged_val = Value::Array(merged);
                    refresh_stock_dict(&merged_val);
                    return Ok(merged_val);
                }
            }
        }
    }

    refresh_stock_dict(&default_stocks);
    Ok(default_stocks)
}

fn clean_html(input: &str) -> String {
    let mut output = String::new();
    let mut in_tag = false;
    for c in input.chars() {
        if c == '<' {
            in_tag = true;
        } else if c == '>' {
            in_tag = false;
        } else if !in_tag {
            output.push(c);
        }
    }
    output.replace("&nbsp;", " ")
}

fn is_valid_equity_or_etf(code: &str, tr_part: &str) -> bool {
    if code.len() < 4 || code.len() > 6 {
        return false;
    }
    if !code.chars().all(|c| c.is_ascii_digit() || c.is_ascii_uppercase()) {
        return false;
    }
    // 排除認購/認售權證與牛熊證 (ISO 10962 CFI code 以 RW 開頭)
    if tr_part.contains(">RW") {
        return false;
    }
    // 1) 4 碼普通股 (上市/上櫃/興櫃，例如 2330, 6419, 7876) 或 4 碼 ETF (0050, 0056)
    if code.len() == 4 && code.chars().all(|c| c.is_ascii_digit()) {
        return true;
    }
    // 2) 特別股 (4 碼數字 + 1 碼英文字母，例如 2881A, 2882B)
    if code.len() == 5
        && code[..4].chars().all(|c| c.is_ascii_digit())
        && code[4..].chars().all(|c| c.is_ascii_uppercase())
    {
        return true;
    }
    // 3) ETF / 債券 ETF / 槓桿反向 ETF (00 開頭，例如 00878, 006208, 00679B, 00631L)
    if code.starts_with("00") {
        return true;
    }
    // 4) ETN (02 開頭 6 碼)
    if code.starts_with("02") && code.len() == 6 {
        return true;
    }
    // 5) TDR 臺灣存託憑證 (91 開頭純數字)
    if code.starts_with("91") && code.chars().all(|c| c.is_ascii_digit()) {
        return true;
    }
    false
}

fn parse_isin_html(html: &str, suffix: &str, market_label: &str) -> Vec<Value> {
    let mut stocks = Vec::new();
    for tr_part in html.split("<tr") {
        if tr_part.is_empty() {
            continue;
        }
        if let Some(td_start) = tr_part.find("<td") {
            let td_content_part = &tr_part[td_start..];
            if let Some(td_close_start) = td_content_part.find('>') {
                let td_inner_part = &td_content_part[td_close_start + 1..];
                if let Some(td_end) = td_inner_part.find("</td>") {
                    let text = &td_inner_part[..td_end];
                    let cleaned = clean_html(text);
                    let cleaned_trimmed = cleaned.trim();
                    let parts: Vec<&str> = cleaned_trimmed
                        .split(|c| c == ' ' || c == '　' || c == '\t')
                        .filter(|s| !s.is_empty())
                        .collect();
                    if parts.len() >= 2 {
                        let code = parts[0].trim();
                        let name = parts[1..].join(" ").trim().to_string();
                        if is_valid_equity_or_etf(code, tr_part) {
                            let mut obj = serde_json::Map::new();
                            obj.insert("code".to_string(), Value::String(code.to_string()));
                            obj.insert("name".to_string(), Value::String(name));
                            obj.insert("symbol".to_string(), Value::String(format!("{}.{}", code, suffix)));
                            obj.insert("market".to_string(), Value::String(market_label.to_string()));
                            stocks.push(Value::Object(obj));
                        }
                    }
                }
            }
        }
    }
    stocks
}

#[tauri::command]
pub async fn update_stock_list(app: tauri::AppHandle) -> Result<Value, String> {
    use tauri::Manager;
    let client = make_client();
    
    // 同步平行下載：1. 上市 (Mode 2)  2. 上櫃 (Mode 4)  3. 興櫃 (Mode 5，例如 7876 鼎晉生技)
    let url_twse = "https://isin.twse.com.tw/isin/C_public.jsp?strMode=2";
    let url_tpex = "https://isin.twse.com.tw/isin/C_public.jsp?strMode=4";
    let url_emg  = "https://isin.twse.com.tw/isin/C_public.jsp?strMode=5";

    let (res_twse, res_tpex, res_emg) = tokio::join!(
        client.get(url_twse).send(),
        client.get(url_tpex).send(),
        client.get(url_emg).send()
    );

    let resp_twse = res_twse.map_err(|e| format!("取得上市清單失敗: {}", e))?;
    let bytes_twse = resp_twse.bytes().await.map_err(|e| format!("讀取上市清單失敗: {}", e))?;
    let (decoded_twse, _, _) = encoding_rs::BIG5.decode(&bytes_twse);
    let twse_stocks = parse_isin_html(&decoded_twse, "TW", "上市");

    let resp_tpex = res_tpex.map_err(|e| format!("取得上櫃清單失敗: {}", e))?;
    let bytes_tpex = resp_tpex.bytes().await.map_err(|e| format!("讀取上櫃清單失敗: {}", e))?;
    let (decoded_tpex, _, _) = encoding_rs::BIG5.decode(&bytes_tpex);
    let tpex_stocks = parse_isin_html(&decoded_tpex, "TWO", "上櫃");

    let mut emg_stocks = Vec::new();
    if let Ok(resp_emg) = res_emg {
        if let Ok(bytes_emg) = resp_emg.bytes().await {
            let (decoded_emg, _, _) = encoding_rs::BIG5.decode(&bytes_emg);
            emg_stocks = parse_isin_html(&decoded_emg, "TWO", "興櫃");
        }
    }

    let mut seen_codes = std::collections::HashSet::new();
    let mut all_stocks = Vec::with_capacity(twse_stocks.len() + tpex_stocks.len() + emg_stocks.len());
    for list in [twse_stocks, tpex_stocks, emg_stocks] {
        for item in list {
            if let Some(code) = item.get("code").and_then(|v| v.as_str()) {
                if seen_codes.insert(code.to_string()) {
                    all_stocks.push(item);
                }
            }
        }
    }

    if all_stocks.is_empty() {
        return Err("下載失敗：未取得任何股票資料，請檢查網路連線。".to_string());
    }

    let count = all_stocks.len();
    let final_json = Value::Array(all_stocks);
    refresh_stock_dict(&final_json);

    let local_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&local_dir).map_err(|e| e.to_string())?;
    let local_path = local_dir.join("taiwan_stocks.json");
    
    if let Ok(serialized) = serde_json::to_string_pretty(&final_json) {
        let _ = std::fs::write(&local_path, serialized);
    }

    Ok(serde_json::json!({
        "status": "success",
        "count": count
    }))
}
