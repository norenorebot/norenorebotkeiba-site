/* ============================================================================
   app.js — 予想サイト 共通ロジック(fetch + レンダリング)
   方針: 判断は format_prediction.py v2 が data.json に焼き込み済み。
         ここは「表示するだけ」。判定・集計・買い目の再発明はしない(指示書§0)。
   ============================================================================ */
'use strict';

var DATA = 'data/';

/* 場別ガイダンス §4.5確定値(運用ルールブック 2026-07-16)。
   出典: format_prediction.py L61-71 VENUE_GUIDANCE と同値(表示専用に転記)。 */
var VENUE_MAP = {
  '京': ['◎', 'いつもの買い方でOK（聖杯の複勝 55件・的中47%・回収103%）'],
  '東': ['◎', '特に馬連が good（馬連3点 54件・的中28%・回収117%）'],
  '福': ['◎', '聖杯の複勝 35件・的中54%・回収105%（参考記録）'],
  '小': ['○', '悪くない傾向'],
  '阪': ['○', '悪くない傾向'],
  '中': ['△', '慎重に・本命は少なめに']
};

/* ---------- 小道具 ---------- */
/* ◎の決め方を切り替えた時刻(format_prediction.MARK_RULE_FROM と同値) */
var MARK_RULE_FROM = '2026-09-27T00:00:00';
/* ◎をいつも勝つ確率1位にした時刻(format_prediction.MARK_PROB_FROM と同値、2026-11-02 判断)。
   これ以降の予想は、サインの買い目の軸が◎と別の馬になることがある → その時は「軸」と書く */
var MARK_PROB_FROM = '2026-11-03T00:00:00';
/* 会場ごとの目安をやめ、中山の特別サインは買わない時刻(format_prediction.VENUE_RULE_FROM と同値、2026-11-02 判断) */
var VENUE_RULE_FROM = '2026-11-03T00:00:00';

function esc(s) {
  if (s === null || s === undefined) return '';
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
/* 辞書引きは必ず「自分のキー」だけ見る。obj[key] は key='constructor'/'__proto__' 等で
   プロトタイプ側を拾い、意図しない値が表示に流れる(2026-07-28 のXSS点検で発見)。 */
function lookup(map, key, fallback) {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : fallback;
}
function pct(x) { return (x === null || x === undefined) ? '—' : (x * 100).toFixed(1) + '%'; }
function num(x, d) { d = (d === undefined) ? 0 : d; return (x === null || x === undefined) ? '—' : Number(x).toFixed(d); }
function signed(x) { if (x === null || x === undefined) return '—'; var v = Number(x); return (v >= 0 ? '+' : '') + v.toFixed(0); }
function dist(x) { return (x === null || x === undefined) ? '' : String(Math.round(Number(x))); }

function plainState(s) {
  if (s === 'V27欠測') return '時計データ不足';
  return s || '';
}
function verdictClass(v) {
  if (!v) return '';
  if (v.indexOf('勝負') >= 0) return 'v-shoubu';
  if (v.indexOf('見送り') >= 0) return 'v-miokuri';
  return 'v-shincho';
}

/* ---------- 表示ラベルを「行動」に揃える(2026-07-26・表示層のみ) ----------
   data.json の verdict.value は判定の“由来”(gapシグナル)を表すため、
   「⚠️慎重 かつ 買い目なし」が最多になる(7/26は32本中25本)。読み手の行動は
   🚫見送りと同じ「買わない」なのに、ラベルが買い目の有無と一致せず
   「結局どれを買うのか」が一目で分からない。
   そこで表示だけを (verdict.value, 買い目の有無) から導出し直す。
   data.json のスキーマ・verdict は一切変更しない(既存アーカイブにも遡及して効く)。
   採点(reconcile_results.py)は bet_tier 基準なので、この変更の影響を受けない。 */
function hasBet(betTier) {
  return !!betTier && betTier !== 'none';
}
/* 買わない理由の2種を区別する。🚫見送りは gap食い違い のときだけ本体が出す判定。 */
function isGapDisagree(verdictValue, gapState) {
  return String(verdictValue || '').indexOf('見送り') >= 0 || gapState === '食い違い';
}
/* → {label, cls, kind}。kind: 'bet'(買い目あり) / 'disagree' / 'nosignal' */
function actionVerdict(verdictValue, betTier, gapState) {
  if (hasBet(betTier)) {
    return { label: verdictValue, cls: verdictClass(verdictValue), kind: 'bet' };
  }
  return {
    label: '🚫見送り', cls: 'v-miokuri',
    kind: isGapDisagree(verdictValue, gapState) ? 'disagree' : 'nosignal'
  };
}
function actionVerdictOf(d) {
  return actionVerdict((d.verdict || {}).value,
                       (d.verdict || {}).bet_tier,
                       (d.gap || {}).state);
}

/* 'no-cache' = 毎回サーバーに「変わった？」だけ聞き、変わっていなければ手元の分を使う（2026-11-11。
   以前の 'no-store' は開くたびに全部を読み直していた。競馬場の弱い電波・電池のため） */
function loadJSON(url) {
  return fetch(url, { cache: 'no-cache' }).then(function (r) {
    if (!r.ok) throw new Error(url + ' が読めません (' + r.status + ')');
    return r.json();
  });
}

/* ---------- やさしい言葉への変換(サイト表示専用・本体/変換層は無改変) ----------
   方針: 競馬用語(複勝・馬連・軸・人気・オッズ)はそのまま。
         システム/統計の専門用語だけ中高生にも分かる言葉へ。 */
var SOFTEN = [
  ['gap食い違い', '評価が食い違い'],
  ['gap一致', '評価が一致'],
  ['聖杯発火でも', '特別サインが出ても'],
  ['聖杯発火', '特別サイン点灯'],
  ['聖杯', '特別サイン'],
  ['格差シグナル', '実力差サイン'],
  ['標準形馬連3点', 'いつもの馬連3点'],
  ['標準形', 'いつもの'],
  ['MC2-4位', '予想の2〜4番手'],
  ['MC順位', '予想順位'],
  ['損失最小化の実績あり', '負けを小さく抑えた実績あり'],
  ['損失最小化実績なし', '負けを抑えた実績はまだなし'],
  ['損失最小化', '負けを小さく抑える'],
  ['的中用', '当てにいく用'],
  ['クラス注記', 'クラス補足'],
  ['gap感度最大', '強さ・時計の差がいちばん効く'],
  ['OP=gap鈍い', '3勝以上=gap鈍い'],   // 条件は 3勝とOP(tier ELITE)。旧文言の「OP=」を表示で読み替え(2026-09-26)
  ['gap鈍い・割引', '強さ・時計の差が効きにくいので低めに見る'],
  ['gap鈍い', '強さ・時計の差が効きにくい'],
  ['勝負56.5%の軸', '1対1なら勝てる割合56.5%の軸'],
  ['本命サイズ半分', '本命の点数を半分に'],
  ['複勝単独は未実測', '複勝だけの成績はまだ測っていない'],
  ['全買い方最良', '全部の買い方でいちばん良い'],
  ['配当妙味', '配当のうまみ'],
  ['妙味', 'うまみ'],
  ['小サイズ', '少なめ'],
  ['サイズ小', '少なめ'],
  ['サイズ半分', '半分に'],
  ['F5', 'まぐれ除き'],
  ['Elo/V27', '「強さ」と「持ち時計」'],
  ['小標本', '件数が少ない'],
  ['場別ガイダンス', '競馬場ごとの傾向'],
  ['シグナル', 'システムのサイン'],
  ['較正フォールバック', 'ものさし合わせが未完了'],
  ['フォールバック', '予備の判定'],
  ['頑健性確認', 'ブレにくさの確認'],
  ['未シード', '乱数を固定していない'],
  ['厳密再現', '完全な再現'],
  ['再生成', '作り直し'],
  ['N基準色', '件数による色分け'],
  ['ベタ買い', '毎回買い'],
  ['§6モニタ', '引き続き見張り'],
  ['モニタ', '見張り'],
  ['判断軸', '判断のよりどころ'],
  ['1段階割引', '1ランク低く見る'],
  ['物差し', '目安'],
  ['推奨なしを明示=判断支援', '「買わない」も大事な判断'],
  ['遡及', '過去に当てはめた']
];
function soften(s) {
  if (s === null || s === undefined) return s;
  var out = String(s);
  SOFTEN.forEach(function (p) { out = out.split(p[0]).join(p[1]); });
  return out;
}

/* ☔鬼神化該当馬(重・不良で一変する条件を満たした馬)を data.json から取る。
   ※本体では Rule0 発火ブロック内のコンソール出力のみで、prob_log/seihai_log に
     記録が無い(2026-07-26 調査)。よって現状この配列は常に空＝道悪行は表示されない。
     本体が Rule0 発火をログに出すようになれば、data.json に kishin が入り自動で表示される。 */
function kishinHorses(d) {
  var k = (d.race || {}).kishin || d.kishin;
  if (!k) return [];
  return (Array.isArray(k) ? k : [k]).filter(Boolean);
}

/* 判定理由を「構造化データ」からやさしい日本語で組み立てる(元の判定文は詳細に残す) */
function plainReason(d) {
  var v = (d.verdict || {}).value || '';
  var g = d.gap || {}, se = d.seihai || {};
  var av = actionVerdictOf(d);
  // 買い目が無いレースは、理由文の側で「バラバラ(危険サイン)」と「条件不足」を区別する。
  if (av.kind === 'disagree') {
    return '「強さ」と「持ち時計」の上位馬がバラバラです（検証済みの危険サイン）。こういうレースは当てにくいので、買わずに見送ります。';
  }
  if (av.kind === 'nosignal' && se.fired && String(d.predicted_at || '') >= VENUE_RULE_FROM && (d.header || {}).venue && String(d.header.venue).charAt(0) === '中') {
    return '🌈特別サインが出ていますが、中山の特別サインは過去の成績が見込みより悪い（2023〜26年の33レースで3着以内が見込みより約12ポイント低い）ので、買わずに見送ります。';
  }
  if (av.kind === 'nosignal') {
    return '買う条件がそろっていないので見送ります。';
  }
  if (v.indexOf('勝負') >= 0) {
    return '「強さ」で見ても「持ち時計」で見ても同じ上位2頭。特別な条件もそろっていて、自信のある一戦です。';
  }
  // ⚠️慎重 — レースの見立て(gap由来)と、特別サイン(独立軸)は別物。
  // 慎重なのに買い目が出るのは矛盾ではないので、後半で「ただし…」と繋いで整合させる。
  var head;
  if (g.v27_missing) head = '過去の「持ち時計」データが足りず、レースとしてははっきり判断できませんでした';
  else if (g.state === '一致') head = '「強さ」と「持ち時計」の上位2頭は同じですが、レースとしての狙いどころはもう一歩です';
  else head = 'レースとしては、はっきりした狙い目がありません';

  if (isConfBet(d)) {
    var ca = betAxis(d);
    return head + '。ただし ' + axisSym(d, ca) + esc(ca || '本命') +
           ' は勝つ確率が45%以上の🎯自信上位なので、その<b>複勝</b>を本線にします（当たり重視・配当は安め）。';
  }
  if (se.fired) {
    // 聖杯発火時: 買い目が出る理由を明示して矛盾に見せない
    return head + '。ただし ' + axisSym(d, se.axis) + esc(se.axis || '本命') +
           ' に特別サインが点灯しているため、下記を<b>控えめのサイズで</b>。';
  }
  return head + '。控えめにします。';
}

/* gapの1行をやさしく */
function plainGap(g) {
  if (!g) return '';
  // どちらも当サイト独自の指標なので、その場で1語ずつ性質を添える(長くしない)。
  // くわしい定義は「このサイトについて」の用語表。
  var E = '「強さ」(実力の指標)';
  var V = '「持ち時計」(独自推定)';
  if (g.v27_missing) return '見方: ' + E + 'の開き ' + num(g.elo_gap_top2, 1) + ' ／ ' + V + 'はデータ不足で今回は測れず';
  var word = g.state === '一致' ? '同じ2頭が上位（一致）' : g.state === '食い違い' ? '上位がバラバラ（食い違い）' : esc(g.state);
  // 2026-10-13〜 持ち時計は新しい時計の指数（開きは 0.2 前後の小さな数になるので小数2桁）
  var vd = g.time_kind === 'time2' ? 2 : 1;
  return '見方: ' + E + 'の開き ' + num(g.elo_gap_top2, 1) + ' ／ ' + V + 'の開き ' + num(g.v27_gap_top2, vd) + ' → <b>' + word + '</b>';
}

/* 正式場名(中山/中京の取り違えが目で分かるように必ず出す) */
var CODE_TO_NAME = {
  '東': '東京', '中': '中山', '京': '京都', '阪': '阪神', '名': '中京',
  '札': '札幌', '函': '函館', '福': '福島', '新': '新潟', '小': '小倉'
};
function venueLabel(d) {
  var h = d.header || {}, r = d.race || {};
  if (r.venue_name) return r.venue_name;
  return CODE_TO_NAME[(h.venue || '').charAt(0)] || h.venue || '';
}
/* 「7/25(土) 中京11R」の形に組み立てる */
function raceTitle(d) {
  var h = d.header || {}, r = d.race || {};
  var ymd = String(r.date || h.date || '');
  var head = '';
  var m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    var wd = ['日', '月', '火', '水', '木', '金', '土'][new Date(ymd + 'T00:00:00').getDay()];
    head = Number(m[2]) + '/' + Number(m[3]) + '(' + wd + ') ';
  }
  return head + venueLabel(d) + (r.no ? ' ' + r.no + 'R' : '');
}

/* ---------- 結果表示(reconcile_results.py が書いた result ブロック) ---------- */
/* 予想は「その時点の記録」として凍結し、結果はここにだけ足す。
   買い目なし(見送り)のレースは「◎が何着だったか」を参考として出すだけで、
   的中・回収の文言は出さない(回収率にも入らない)。 */
var TIER_LABEL = {
  seihai_fukusho: '複勝',
  gap_fukusho: '複勝',
  seihai_umaren: '馬連3点',
  group_fukusho: '複勝（試験運用）',
  step_umaren: '馬連1点（試験運用）',
  wide3: 'ワイド3点（試験運用）',
  conf_fukusho: '複勝（本線）'
};
/* 買い目の種類 → サインの名前(2026-09-28 試験運用の2つを追加。📐実力差サインは研究終了で新しい予想には出ない) */
var SIGN_LABEL = {
  seihai_fukusho: '🌈特別サイン', seihai_umaren: '🌈特別サイン', gap_fukusho: '📐実力差サイン',
  group_fukusho: '🧪上位一致サイン', step_umaren: '🧪段差サイン', wide3: '🧪3頭ワイド',
  conf_fukusho: '🎯自信上位'
};
/* 🎯自信上位の◎複勝を本線にした日（2026-11-14 判断、これ以降に出した予想＝11/15 のレースから。format_prediction.CONF_BET_FROM と同じ）。
   同じ日から 🌈特別サインは試験運用。過去（B-2 v5、2024〜2026-06）: 627R 当たり87.1%・複勝回収96.5%、◎の94%が1番人気。 */
var CONF_BET_FROM = '2026-11-14T00:00:00';
function isConfBet(d) { return ((d && d.verdict) || {}).bet_tier === 'conf_fukusho'; }
var TRIAL_FROM = '2026-09-28T00:00:00';
function renderResultLine(d) {
  var res = d.result;
  if (!res) return '';
  if (res.status !== '確定') {
    // res.reason は内部診断用の文言なのでそのまま出さない(「最新 20260719 < 20260726」等)。
    return '<div class="result-line pending">結果: <b>結果待ち</b>' +
           ' <span class="note">（着順・払戻のデータが届きしだい、自動で入ります）</span></div>';
  }
  var b = res.bet || {};
  var rk = (b.axis_rank === null || b.axis_rank === undefined) ? null : b.axis_rank;
  var axisTxt = axisSym(d, b.axis) + esc(b.axis || '') + ' ' + (rk === null ? '着順なし' : esc(rk) + '着');

  if (b.hit === null || b.hit === undefined) {
    // 買い目なし＝見送り。降りた判断の事後確認(参考)であり、買い目ではない。
    return '<div class="result-line ref">結果: ' + axisTxt +
           ' <span class="note">（買い目なしのレース＝見送った判断の事後確認です。成績には入れていません）</span></div>';
  }
  var label = lookup(TIER_LABEL, b.tier, '買い目');
  var money = (b.hit ? '　払戻 ' + Math.round(b.payout) + '円（' + Math.round(b.cost) + '円買って）'
                     : '　' + Math.round(b.cost) + '円ハズレ');
  return '<div class="result-line ' + (b.hit ? 'hit' : 'miss') + '">結果: ' + axisTxt +
         ' → <b>' + label + (b.hit ? '的中' : 'ハズレ') + '</b>' + money + '</div>';
}

/* 折りたたみの末尾に置く「閉じる」リンク。
   スマホでは開いた中身が3画面分ほどになり、閉じるために画面上部まで戻る必要があった。
   読み終わった位置で閉じられるようにする。CSPでインラインhandlerが使えないので、
   クリックは bindDetailsUX() の委譲リスナで拾う。 */
var CLOSE_LINK = '<div class="close-wrap"><a href="#" class="close-details">▲ 閉じる</a></div>';

/* カードのアンカーid。**ASCIIの連番**にする。
   場コード(漢字)を id に入れて encodeURIComponent すると、id は "r-%E5%90%8D-6" のまま
   なのにブラウザは href の "#r-%E5%90%8D-6" をデコードして "r-名-6" を探すため一致しない
   (実測でリンク5件すべて切れた)。表示順の通し番号なら日本語を持ち込まずに済む。 */
function raceAnchor(idx) {
  return 'race-' + idx;
}

/* 【削除済み: betMark() の行頭「●」】(2026-08-04)
   淡色化だけでは判別が足りず一度 ● を足したが、薄クリーム背景(#fffbe6)を入れた時点で
   十分に見分けが付いたため記号は不要になった(実機確認)。
   識別は「背景色(買い目のみ薄クリーム)」＋「文字色(#000 / #555)」の2つで行う。 */

/* ---------- その日のサマリー(最新予想ページ上部) ----------
   「買うレース」と「見送り」を最初に分けて見せる。罫線とテキストのみ(§6)。 */
function renderDaySummary(rows) {
  // rows: [{d: data.json, idx: 表示順(アンカーと対応)}]
  var bets = rows.filter(function (x) { return actionVerdictOf(x.d).kind === 'bet'; });
  var skips = rows.filter(function (x) { return actionVerdictOf(x.d).kind !== 'bet'; });

  var html = '<div class="day-summary">';
  if (!bets.length) {
    html += '<div class="ds-head">本日は買い目のあるレースがありません</div>';
    html += '<div class="note">見送り ' + skips.length + ' 件。' +
            '「買わない」も結論として出しています。</div>';
  } else {
    html += '<div class="ds-head">買い目のあるレース: <b>' + bets.length + '</b> 件</div>';
    html += '<ul class="ds-list">';
    bets.forEach(function (x) {
      var d = x.d, se = d.seihai || {}, tier = (d.verdict || {}).bet_tier;
      var axis = betAxis(d) || '—';
      var sign = (se.fired && tier !== 'conf_fukusho') ? '🌈特別サイン' : (SIGN_LABEL[tier] || '');
      var what = TIER_LABEL[tier] || '';
      html += '<li><a href="#' + esc(raceAnchor(x.idx)) + '">' +
              esc(venueLabel(d)) + (d.race && d.race.no ? esc(d.race.no) + 'R' : '') + '</a>' +
              '　' + axisSym(d, axis) + esc(axisUmaban(d, axis) ? axisUmaban(d, axis) + '番 ' + axis : axis) +
              '　<span class="note">' + esc(sign) + (what ? '／' + esc(what) : '') + '</span></li>';
    });
    html += '</ul>';
    html += '<div class="note">見送り: <b>' + skips.length + '</b> 件</div>';
  }
  // 2026-10-18〜: 🎯 自信上位（折りたたみ）
  var cl = [];
  rows.forEach(function (x) {
    var c = confPick(x.d);
    if (c) cl.push('<li><a href="#' + esc(raceAnchor(x.idx)) + '">' + esc(venueLabel(x.d)) + (x.d.race && x.d.race.no ? esc(x.d.race.no) + 'R' : '') + '</a>' +
                   '　' + (c.umaban ? esc(c.umaban) + '番 ' : '') + esc(c.name) + (confShield(x.d) ? ' 🛡️' : '') + '　<span class="note">勝つ確率 ' + pct(c.mc_win) + '</span></li>');
  });
  if (cl.length) {
    html += '<details class="note ks-box"><summary>🎯 自信上位 ' + cl.length + 'レース</summary>' +
            (String(((cl.length && rows[0]) ? rows[0].d.predicted_at : '') || '') >= CONF_BET_FROM
              ? '<div class="dim">勝つ確率1位の馬が45%以上のレース。その馬の<b>複勝が本線の買い目</b>です。過去は 3着以内 約87%・複勝の回収 約96%（ほとんど1番人気で配当は安め・回収は100%に届きません）。</div><ul class="ds-list">'
              : '<div class="dim">勝つ確率1位の馬が45%以上のレース。過去は その馬の勝率 約52%・3着以内 約88%（ほぼ1番人気で配当は安め）。記録中の目安で、買いの合図ではありません。</div><ul class="ds-list">') + cl.join('') + '</ul></details>';
  }
  // 2026-11-29〜: 🛡️ 試験運用（◎の前走が上がり最速 × 自信上位2割ほど、🎯以外）
  var tl = [];
  rows.forEach(function (x) {
    var t = trialShield(x.d);
    if (t) tl.push('<li><a href="#' + esc(raceAnchor(x.idx)) + '">' + esc(venueLabel(x.d)) + (x.d.race && x.d.race.no ? esc(x.d.race.no) + 'R' : '') + '</a>' +
                   '　' + (t.umaban ? esc(t.umaban) + '番 ' : '') + esc(t.name) + '　<span class="note">勝つ確率 ' + pct(t.mc_win) + '</span></li>');
  });
  if (tl.length || cl.length) {
    html += '<details class="note ks-box"><summary>🛡️ 上がり最速の◎ ' + tl.length + 'レース（試験運用）</summary>' +
            '<div class="dim">🎯には届かないが勝つ確率が上位2割ほどで、◎の前走が上がり最速のレース。過去（2024〜26）3着以内 約87%。🎯の◎が上がり最速のレース（一覧の🛡️）は 約91%。記録中の目安で、買い目は変えていません。</div>' +
            (tl.length ? '<ul class="ds-list">' + tl.join('') + '</ul>' : '<div class="dim">今日は該当なし。</div>') + '</details>';
  }
  // 2026-10-17〜: 検証中の注目（買い目とは別枠）
  var kl = [];
  rows.forEach(function (x) {
    kenshoPicks(x.d).forEach(function (k) {
      kl.push('<li><a href="#' + esc(raceAnchor(x.idx)) + '">' + esc(venueLabel(x.d)) + (x.d.race && x.d.race.no ? esc(x.d.race.no) + 'R' : '') + '</a>' +
              '　' + (k.umaban ? esc(k.umaban) + '番 ' : '') + esc(k.name) + '　<span class="note">' + esc(k.label) + '</span></li>');
    });
  });
  if (kl.length) {
    // 折りたたみ（押すと開く）。トップで目立たせない
    html += '<details class="note ks-box"><summary>🔍 検証中の注目 ' + kl.length + '頭</summary>' +
            '<div class="dim">記録を付けている途中の条件です。買いの合図ではありません（買い目の判定には使っていません）。</div><ul class="ds-list">' + kl.join('') + '</ul></details>';
  }
  html += '</div>';
  return html;
}
/* ◎の馬名は seihai.axis が無い時(実力差サイン等)に表から拾う */
/* ◎の馬番。実際に馬券を買うときに必要なので、買い目とサマリーにも出す。
   data.json の horses[] は umaban を持っている(prob_log から素通しされている)。 */
function axisUmaban(d, name) {
  var rows = d.horses || [];
  var hit = null;
  if (name) {
    hit = rows.filter(function (x) { return x.name === name; })[0];
  }
  if (!hit) hit = rows.filter(function (x) { return x.mark === '◎'; })[0];
  return hit && hit.umaban ? hit.umaban : null;
}
/* 買い目の文中の馬名すべてに「N番」を添える。エンジンが出した文言は組み替えず、
   馬名の直前に番号を差し込むだけにする(表示層の加工に留める)。
   馬連3点は相手の馬番も無いと実際に買えないので、軸だけでなく全馬名を対象にする。
   ※長い名前から先に置換する(短い名前が長い名前の一部に含まれる場合の二重置換を防ぐ)。
     一度の走査で置き換えるため、差し込んだ「N番」がさらに置換されることもない。 */
function withUmaban(text, d) {
  var rows = (d.horses || []).filter(function (x) { return x.name && x.umaban; });
  if (!rows.length) return text;
  // 長い名前から先に照合する(短い名前が長い名前の一部でも誤爆しない)
  var names = rows.map(function (x) { return x.name; })
                  .sort(function (a, b) { return b.length - a.length; });
  var byName = {};
  rows.forEach(function (x) { byName[x.name] = x.umaban; });

  // 正規表現は使わない(馬名のエスケープが事故の元)。左から1回だけ走査して置き換える。
  // 差し込んだ「N番」を再度走査しないので、二重置換も起きない。
  var src = String(text), out = '', i = 0;
  while (i < src.length) {
    var matched = null;
    for (var k = 0; k < names.length; k++) {
      if (src.startsWith(names[k], i)) { matched = names[k]; break; }
    }
    if (matched) {
      out += lookup(byName, matched, '') + '番 ' + matched;
      i += matched.length;
    } else {
      out += src.charAt(i);
      i += 1;
    }
  }
  return out;
}

/* 買い目の軸: 特別サインは seihai.axis、試験運用のサインは verdict.trials の軸、それ以外は◎(reconcile_results.read_bet と同じ) */
function betAxis(d) {
  var se = d.seihai || {}, v = d.verdict || {}, tier = v.bet_tier;
  if (tier !== 'conf_fukusho' && se.fired && se.axis) return se.axis;
  var t = (v.trials || []).filter(function (x) { return x.kind === tier && x.axis; })[0];
  return t ? t.axis : axisFromRows(d);
}
/* 軸の馬に付ける記号。◎と同じ馬(または切り替え前の予想)なら◎、違えば「軸 」 */
function axisSym(d, name) {
  if (String(d.predicted_at || '') < MARK_PROB_FROM || !name || name === axisFromRows(d)) return '◎';
  return '軸 ';
}
function axisFromRows(d) {
  var r = (d.horses || []).filter(function (x) { return x.mark === '◎'; })[0];
  return r ? r.name : null;
}

/* 出走メンバーの取り込みミスがあった予想の注記(2026-08-16)。
   予想そのものは当時のまま保存し、書き換えない。表示層は data.json の
   incomplete_entry を読むだけで、日付のハードコードはしない。 */
function incompleteNote(d) {
  var ie = d.incomplete_entry;
  if (!ie) return '';
  var n = ie.missing || 1;
  var size = (ie.field_size && ie.used)
    ? '（' + esc(ie.used) + '頭で計算／実際は' + esc(ie.field_size) + '頭立て）' : '';
  return '<div class="incomplete-note">※ この予想は出走メンバーの取り込みミスにより' +
         esc(n) + '頭欠けた状態で計算されています' + size +
         '（最大の馬番の馬が未反映）。予想内容は当時のまま保存しています。</div>';
}

/* ---------- 結論カード(ブロック1 + 折りたたみ2/3) ---------- */
function renderVerdictCard(d, idx, opt) {
  opt = opt || {};
  var h = d.header || {}, v = d.verdict || {}, se = d.seihai || {}, g = d.gap || {};
  var vg = d.venue_guidance || {};
  var r = d.race || {};
  var av = actionVerdictOf(d);          // 表示ラベルは「行動」基準(買い目の有無で決まる)
  var course = esc(h.surface) + dist(h.distance);
  var title = esc(raceTitle(d)) + '　' + course + ' ' + esc(h.race_class);
  var vm = VENUE_MAP[(h.venue || '').charAt(0)];
  var vgLabel = vm ? (vm[0] + ' ' + vm[1]) : ((vg.mark || '—') + ' ' + soften(vg.note || '目安なし'));
  var vgNew = String(d.predicted_at || '') >= VENUE_RULE_FROM;   // 2026-11-03〜 会場の目安は出さない

  var html = '';
  // サマリーから飛べるようにアンカーを振り、見送りは淡色クラスを足す。
  // (色を足すのではなく引くことで、買い目ありを相対的に浮き上がらせる)
  html += '<div class="verdict-block' + (av.kind === 'bet' ? '' : ' vb-skip') +
          (idx === undefined ? '">' : '" id="' + esc(raceAnchor(idx)) + '">');
  if (!opt.noSokatsu) html += '<div class="rid">▼ ' + title +
          (vgNew ? '' : '　<span class="note">[' + esc(venueLabel(d)) + ': ' + esc(vgLabel) + ']</span>') + '</div>';
  html += incompleteNote(d);
  if (!opt.noSokatsu) html += '<div class="line">判定: <span class="' + av.cls + '">' + esc(av.label) + '</span></div>';   // 簡単なカードの中では上に出ている
  html += specialNote(d);
  if (isShinba(d)) {
    html += '<div class="line">ℹ️ 新馬戦: <span class="note">初めて走る馬ばかりで、この予想の材料は血統・騎手・枠などに限られます。過去は予想の◎の3着以内 約56%に対し、1番人気は約73%で、市場の方がずっと正確です。参考程度に見てください（買い目は出しません）</span></div>';
  }
  if (isOpHandicap(d)) {
    html += '<div class="line">⚠️ OP以上のハンデ戦: <span class="note">斤量で力の差を埋めるレースで荒れやすく、過去は1番人気の勝率 約18%（ふつうは約30%）、勝ち馬の3頭に1頭が6番人気以下。予想の◎も3着以内が4割前後に下がるので、自信の目安（🎯）は付けません</span></div>';
  }
  var cp = confPick(d);
  if (cp) {
    html += '<div class="line">🎯 自信上位' + (confShield(d) ? '🛡️' : '') + ': ' + (cp.umaban ? esc(cp.umaban) + '番 ' : '') + '<b>' + esc(cp.name) + '</b>（勝つ確率 ' + pct(cp.mc_win) + '）' +
            (isConfBet(d)
              ? ' <span class="note">勝つ確率45%以上のレース。この馬の<b>複勝が本線の買い目</b>です。過去は 3着以内 約87%・複勝の回収 約96%（ほとんど1番人気で配当は安め）</span></div>'
              : ' <span class="note">勝つ確率45%以上のレース。過去は この馬の勝率 約52%・3着以内 約88%。人気でも強い本命の目安で配当は安め。記録中の目安で、買いの合図ではありません</span></div>');
  }
  if (confShield(d)) html += '<div class="line">🛡️ <span class="note">🎯の◎の前走が上がり最速。この形は過去（2024〜26）3着以内 約91%（🎯で一言なしは約84%）。いちばん堅い部類です</span></div>';
  var ts = trialShield(d);
  if (ts) html += '<div class="line">🛡️ 試験運用: ' + (ts.umaban ? esc(ts.umaban) + '番 ' : '') + '<b>' + esc(ts.name) + '</b>（勝つ確率 ' + pct(ts.mc_win) + '） <span class="note">勝つ確率が自信上位2割ほどで、◎の前走が上がり最速。過去（2024〜26）3着以内 約87%（🎯の一言なしと同じくらい）。記録中の目安で、買い目は変えていません</span></div>';
  // plainReason は動的部分に esc 済みの安全なHTMLを返す(強調と馬名を含むため二重エスケープしない)
  html += '<div class="line">' + plainReason(d) + '</div>';

  if (se.fired) {
    var u = se.is_ultimate ? '🌈特別サイン(最上位)' : '🌈特別サイン';
    html += '<div class="line"><span class="seihai">' + u + '点灯: ' + axisSym(d, se.axis) + esc(se.axis) + '</span>' +
            (se.skills_str ? ' <span class="note">' + esc(se.skills_str) + '</span>' : '') + '</div>';
  }

  // ◎の調教と時計の裏付け(2026-09-28〜・表示だけ、買い目は変えない)。未勝利〜2勝で ◎が時計2位以内かつ調教あり。
  var ab = d.axis_backing;
  if (ab && ab.on) {
    html += '<div class="line"><span class="backing">🛡️調教と時計の裏付け</span> <span class="note">' + esc(ab.note || '') + '</span></div>';
  }

  if (av.kind === 'bet') {
    {   // 簡単なカードの中では、上のやさしい買い目のくわしい元の文として出す
      html += '<div class="bet">' + (opt.noSokatsu ? '買い目（くわしく）:' : '買い目:') + '</div><ul>';
      (d.bets || []).forEach(function (b) { html += '<li>' + esc(withUmaban(soften(b), d)) + '</li>'; });
      html += '</ul>';
    }
  } else {
    // 見送り: 定型の「買い目なし」は省き、参考の本命(◎)と勝つ確率だけ1行で出す(2026-09-26)
    // 参考の本命は新しい決め方(勝つ確率1位)の予想だけに出す。従来の◎(強さ1位)は勝つ確率が低いことがあり、1行で目立たせると誤解を招く
    var ax = String(d.predicted_at || '') >= MARK_RULE_FROM ? (d.horses || []).filter(function (x) { return x.mark === '◎'; })[0] : null;
    if (ax) {
      html += '<div class="line note">参考の本命: ◎' + (ax.umaban ? esc(ax.umaban) + '番 ' : '') + esc(ax.name) +
              (ax.mc_win !== null && ax.mc_win !== undefined ? '（勝つ確率 ' + pct(ax.mc_win) + '）' : '') +
              '　買い目はありません</div>';
    }
  }
  html += renderResultLine(d);
  if ((d.bet_notes || []).length) {
    html += '<div class="note">';
    (d.bet_notes || []).forEach(function (n) { var t = soften(n); html += (t.charAt(0) === '※' ? '' : '※ ') + esc(t) + '<br>'; });
    html += '</div>';
  }
  // やめる目安(8倍以上は複勝の的中が35%以下。2026-09-30 に 8〜15倍 から変更)。買い目が無いレースでは
  // そもそも買わないので出さない(表示ラベルが🚫見送りなのに買う条件を出すと矛盾する)。
  if (av.kind === 'bet') {
    html += '<div class="line note">やめる目安: 本命の単勝オッズが8倍以上なら買わない（8倍未満ならオッズが動いても判断は変えない）</div>';
  }
  // 考察（2026-09-30〜、買い目のあるレースだけ）: 予想の時点のデータ（race_notes.py の事実の一覧）だけから書いた短い文章。公開後は書き換えない
  if (d.commentary && d.commentary.text) {
    html += '<div class="commentary"><div class="commentary-h">考察（参考）</div>' +
      String(d.commentary.text).split(/\n+/).map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('') +
      '<div class="note">※ 予想の時点で分かるデータ（前走・前々走の成績、各馬の点数の内訳、ペースの予想、コースの形）だけから書いた参考の文章です。</div></div>';
  }

  // 過去走の記事（2026-11-09〜、race_story.py）: 過去のデータから拾った比較材料を欄ごとに開閉。予想の印・確率には使っていない
  // opt.noSokatsu（上の簡単なカードで総括を出した時）は総括を省き、どの欄も閉じておく
  var stKeys = (d.story && d.story.sections) ? Object.keys(d.story.sections).filter(function (k) { return !(opt.noSokatsu && k === '総括'); }) : [];
  if (stKeys.length) {
    var st = d.story.sections, keys = stKeys;
    html += '<div class="commentary story"><div class="commentary-h">比較材料（過去走から）</div>' +
      keys.map(function (k, i) {
        return '<details class="st-sec"' + (i === 0 && !opt.noSokatsu ? ' open' : '') + '><summary>' + esc(k) + '<span class="st-n">' + st[k].length + '</span></summary>' +
          st[k].map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('') + '</details>';
      }).join('') +
      '<div class="note">※ ' + esc(d.story.note || '') + '</div></div>';
  } else if (d.yomimono && d.yomimono.paragraphs && d.yomimono.paragraphs.length) {
    var ym = d.yomimono;
    html += '<div class="commentary yomimono"><div class="commentary-h">展開の読み物（参考）</div>' +
      ym.paragraphs.map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('') +
      '<div class="note">※ ' + esc(ym.note || '') + '</div></div>';
  }

  // 当日チェック — 検証済みの物差しだけを、該当する時だけ出す。
  //   ・馬体重±10kg は削除(休み明け等で日常的に起き、検証済みの物差しでもないため雑音)
  //   ・オッズ8倍以上は「やめる目安」と重複するため削除(情報自体は上に残っている)
  //   ・道悪は ☔鬼神化該当馬がいる時だけ表示(該当馬名も出す)
  // 項目が1つも無ければ欄ごと出さない。
  var checks = [];
  var kishin = kishinHorses(d);
  if (kishin.length) {
    checks.push('☐馬場が重・不良に悪化したら <b>' + kishin.map(esc).join('・') +
                '</b> に注意（道悪(みちわる)で一変する条件を満たしています）');
  }
  // 2026-10-14: ◎が休み明け（前走から3か月以上）なら当日の馬体重を確認（BODY_WEIGHT_20261014.md:
  //   休み明けで−10kg以下の◎は3着内 約50%（ふつうの◎ 約60%）、複勝回収も 58〜59%（2021〜26 の両期間）。体重は発走の約1時間前に発表）
  var axh = (d.horses || []).filter(function (x) { return x.mark === '◎'; })[0];
  if (axh && ((axh.breakdown || {}).career_flags || []).indexOf('休み明け') >= 0) {
    checks.push('☐◎<b>' + esc(axh.name) + '</b>は休み明け。当日の馬体重が前走から<b>10kg以上減っていたら見送り</b>（過去の◎の3着内は約50%、ふつうは約60%）');
  }
  if (checks.length) {
    html += '<div class="checklist">⏰ 当日チェック: ' + checks.join('　') + '</div>';
  }

  /* ブロック2【根拠】折りたたみ */
  // PC（641px以上）では最初から開いておく（スマホは縦に長くなるので閉じたまま）
  var pcOpen = window.matchMedia && window.matchMedia('(min-width: 641px)').matches;
  html += '<details' + (pcOpen ? ' open' : '') + '><summary>くわしい根拠を見る（各馬の点数・強さと時計の見方）</summary>';
  html += '<div class="note">' + plainGap(g) + '</div>';
  html += modelNote(d);
  html += renderHorsesTable(d.horses || [], d);
  html += renderLearningProfile(d.learning_profile || {});
  // 展開予想図は根拠の中(能力の表を見てから展開を見る順)。入れ子なのでスマホのアコーディオンで閉じられない
  html += renderFormation(d);

  /* ブロック3【詳細】深折りたたみ */
  html += '<details><summary>くわしい数字（競馬に詳しい方向け）</summary>';
  html += renderDetail(d, v.reason);
  html += CLOSE_LINK;
  html += '</details>';
  html += CLOSE_LINK;
  html += '</details>';

  html += '</div>';
  return html;
}

/* この予想の計算に入っている追加項目(2026-09-26)。
   about の「2026年9月26日以降の予想から加えています」だけでは、どの予想に入っているか分からないため。
   data.json の model は format_prediction.model_info が公開時に記録する(公開済みの予想には無い)。
     model 無し / engine V9.0 → 9月の追加項目が入る前の計算(公開済み351件は全件これで確認済み)
     applied … 実際に効いた項目だけを並べる(V9.3 は corner_src が無いと黙って外れるため、
               版の名前ではなく「効いたかどうか」で書く)。
   新馬戦は前走・戦績が無いので、前走の内容・戦績が入らないのが正常(「入っていない」と書かない)。 */
var MODEL_ITEMS = [['time', '時計'], ['ped', '新馬戦の血統'], ['trip', '前走の内容'],
                   ['jstr', '騎手の過去1年の成績'], ['career', 'これまでの戦績と条件替わり'],
                   ['draw', '枠の有利不利（開催日目・馬場）']];
function modelNote(d) {
  var m = d.model;
  if (!m || m.engine === 'V9.0' || !m.applied) {
    return '<div class="note">この予想は、2026年9月26日に足した項目（時計・前走の内容・騎手の過去1年の成績・' +
           'これまでの戦績など）が入る前の計算です。</div>';
  }
  var a = m.applied;
  var rc = String((d.header || {}).race_class || '');
  var shinba = rc.indexOf('新馬') >= 0 || rc.indexOf('メイクデビュー') >= 0;
  var on = MODEL_ITEMS.filter(function (it) { return a[it[0]]; }).map(function (it) { return it[1]; });
  // 本来入るはずなのに入らなかった項目(新馬戦の前走・戦績、新馬戦以外の血統は対象外なので除く)
  var miss = MODEL_ITEMS.filter(function (it) {
    if (!(it[0] in a) || a[it[0]]) return false;
    if (it[0] === 'ped') return shinba;
    if (it[0] === 'trip' || it[0] === 'career') return !shinba;
    if (it[0] === 'draw') return false;   // 芝の開催5日目以降・良などは当てはまる条件が無いだけ(データ不足ではない)
    return true;
  }).map(function (it) { return it[1]; });
  var html = '<div class="note">この予想の計算に入っている追加項目: ' +
             (on.length ? esc(on.join('・')) : 'なし');
  if (miss.length) html += '（' + esc(miss.join('・')) + 'は、データが無く入っていません）';
  return html + '</div>';
}

/* 調教セルの表記を詰める(2026-09-06)。
   「🌟調教(1.14倍)」→「🌟1.14」。列見出しが既に「調教」なので、
   セル内の「調教」3文字は重複しており、落としても情報は減らない。
   馬番列を足したぶん馬名列が 102→82px に痩せて表が126px縦に伸びたが、
   この短縮で 685px 水準へ戻る(先週直した「開いた中身が長すぎる」問題に逆行させない)。
   data.json は書き換えず表示時に詰める。過去のアーカイブにも同じ表記が適用される。
   想定外の書式が来たら元の文字列をそのまま出す(消さない)。 */
function shortChokyo(v) {
  var t = String(v || '');
  if (!t) return '';
  // 先頭の記号は決め打ちしない。今は🌟だけだが、別の記号でランクを表すように
  // なった時に🌟へ潰してしまわないよう、「調教(…倍)」の部分だけを削る。
  var m = t.match(/^(.*?)調教\(([0-9]+\.[0-9]+)倍\)$/);
  return m ? m[1] + m[2] : t;
}

/* ⇅ = 実力の点数の順位と前日の総合点の順位が SWAP_MIN 以上動いた馬(2026-09-26)。
   data.json の swap は「1つでも順位が違えば真」で、公開済み351件の 57% の馬に付いていた
   (順位差 0:43% / 1:31% / 2:15% / 3以上:11%)。2026-09 に本体へ足した項で前日の総合点の
   上下が大きくなり、推定で 7割超に増える → 目印として働かないので、サイト側で数え直す。
   3つ以上なら現状 11%(足した項の後で推定 25% 前後)。data.json は書き換えないので
   公開済みの予想にも同じ基準で表示される(表示上の注記であって予想の中身ではない)。 */
var SWAP_MIN = 3;
function bigSwaps(rows) {
  var ok = rows.filter(function (r) {
    return r.jitsuryoku !== null && r.jitsuryoku !== undefined &&
           r.zenjitsu !== null && r.zenjitsu !== undefined;
  });
  var rankOf = function (key) {
    var order = ok.slice().sort(function (a, b) { return b[key] - a[key]; });
    var m = {};
    order.forEach(function (r, i) { m[r.name] = i; });
    return m;
  };
  var jr = rankOf('jitsuryoku'), zr = rankOf('zenjitsu');
  var out = {};
  ok.forEach(function (r) { if (Math.abs(jr[r.name] - zr[r.name]) >= SWAP_MIN) out[r.name] = true; });
  return out;
}

/* このレースの◎の決め方（2026-10-04）。サインが無いレースの◎は「勝つ確率1位」というだけで、特別な推奨ではないことをはっきり書く。
   決め方は format_prediction.mark_axis と同じ順: 特別サイン → 実力差サイン → 試験運用のサイン → 勝つ確率1位。 */
function axisRuleNote(d) {
  var se = d.seihai || {}, tier = (d.verdict || {}).bet_tier;
  if (String(d.predicted_at || '') >= MARK_PROB_FROM) {
    // 2026-11-03〜 ◎はいつも勝つ確率1位。サインの軸が別の馬なら書き分ける
    var ba = betAxis(d), mk = axisFromRows(d);
    var base = 'このレースの◎は勝つ確率がいちばん高い馬です。';
    if (hasBet(tier) && ba && ba !== mk) {
      return base + 'サインの買い目の軸（軸 ' + esc(ba) + '）は◎とは別の馬です。';
    }
    if (hasBet(tier)) return base + 'サインの買い目の軸も◎です。';
    if (se.fired) return base + '🌈特別サインは出ていますが、このレースは買い目にしていません。';
    return base + 'サインは出ていないので、特別に推している馬ではありません。';
  }
  if (se.fired) return 'このレースの◎は🌈特別サインが出た馬です。';
  if (tier === 'gap_fukusho') return 'このレースは📐実力差サインで買うので、◎は「強さ」がいちばん高い馬です。';
  if (tier === 'group_fukusho') return 'このレースは🧪上位一致サインで買うので、◎は「強さ」がいちばん高い馬です。';
  if (tier === 'wide3') return 'このレースは🧪3頭ワイドで買うので、◎は3頭の中で勝つ確率がいちばん高い馬です。';
  if (tier === 'step_umaren') return 'このレースは🧪段差サインで買うので、◎は総合点（戦績・枠順の加点を除く）がいちばん高い馬です。';
  return 'このレースはサインが出ていないので、◎は勝つ確率がいちばん高い馬という意味だけで、特別に推している馬ではありません。';
}

// 実力の点数・前日の総合点・上げ下げの列（2026-11-10〜 表に出さない。データは予想ファイルに残る）
var SHOW_POINTS = false;
// 詳細の強さ・持ち時計・上がりの上位4頭の一覧（2026-11-10〜 出さない）
var SHOW_RANK_LISTS = false;

// 信頼・注意の一言（2026-11-29〜、horse_hints.py）。根拠は title に。印と確率は変えない
function hintLine(r) {
  if (!r.hints || !r.hints.length) return '';
  return r.hints.map(function (x) {
    var ic = x.kind === 'trust' ? '🛡️' : '⚠️';
    return '<br><span class="jk" title="' + esc(x.why || '') + '">' + ic + esc(x.text) + (x.detail ? '：' + esc(x.detail) : '') + '</span>';
  }).join('');
}

function renderHorsesTable(rows, d) {
  var kNames = kenshoPicks(d || {}).map(function (k) { return k.name; });   // 🔍 検証中の注目（表示だけ）
  // 死んでいる列は出さない: オッズが全行空ならオッズ列ごと省く
  var hasOdds = rows.some(function (r) { return r.odds !== null && r.odds !== undefined; });
  var swaps = bigSwaps(rows);
  var hasSwap = rows.some(function (r) { return swaps[r.name]; });
  // 調教は「このシステムで唯一 独立した価値が検証済みの軸」なので、該当馬がいれば列を出す
  // 2026-10-17〜: 調教の順位（2週間・同じトレセン・同じコースの中で何位か）。全体が上位30%以内か終いが上位5%以内の馬だけ出す
  // 調教の順位は 🌟の馬と、終いが1%以下の馬だけ出す（2026-11-10〜。🌟なしで全体だけ1%以下の馬は 3着内17%＝平均以下、
  // 🌟なしでも終い1%以下は 33%。過去の大きな集計でも効くのは終い: SHIMAI_20261016）
  var ckShow = function (r) { var c = r.chokyo_rank; return c && (r.chokyo || (c.f1_pct !== undefined && c.f1_pct <= 1)); };
  // 全体と終いの両方が1%以下は 🌟🌟（2021〜の集計で 全体0〜1%×終い0〜2% の3着内 31%、平均22%）
  var ckStar = function (r) { var c = r.chokyo_rank || {}; var both = c.pct !== undefined && c.pct <= 1 && c.f1_pct !== undefined && c.f1_pct <= 1; return r.chokyo ? (both ? '🌟🌟' : '🌟') : ''; };
  var hasChokyo = rows.some(function (r) { return r.chokyo || ckShow(r); });

  // ◎と表の並びは別の決め方なので先に断る(2026-09-26改訂)。
  //   ◎ = 🌈特別サインの馬、出ていなければ「強さ」(実力の点数)1位(format_prediction.build_race)。
  //       公開済み351件で全件この規則どおり(聖杯28・強さ1位323)。勝つ確率1位とは限らない(38%で不一致)。
  //   ○▲△ = 勝つ確率の順。表も勝つ確率の順(僅差だと計算の揺れで前後しうる)。
  //   旧文「印はレース全体の評価順」は◎について成り立たないので置き換えた。
  //   2026-09-27 以降に確定した予想(predicted_at)は、特別サインも実力差サインも無いレースの◎を「勝つ確率1位」にした
  //   (format_prediction.mark_axis / MARK_RULE_FROM。公開済みの予想は従来の決め方のまま)。
  var newMark = String((d && d.predicted_at) || '') >= MARK_RULE_FROM;
  var trialMark = String((d && d.predicted_at) || '') >= TRIAL_FROM;
  // 2026-10-04: 決め方を全部並べると「◎＝特別サインの馬」と読めてしまうので、このレースの◎の決め方だけを書く
  var html = trialMark
    ? '<div class="note">' + axisRuleNote(d) +
      '○▲△と表の並びは勝つ確率の高い順です（僅差だと順番が前後することがあります）。</div>'
    : newMark
    ? '<div class="note">◎は🌈特別サインの馬、📐実力差サインで買うレースは「強さ」がいちばん高い馬、' +
      'それ以外は勝つ確率がいちばん高い馬です。○▲△と表の並びは勝つ確率の高い順です' +
      '（僅差だと順番が前後することがあります）。</div>'
    : '<div class="note">◎は🌈特別サインの馬（出ていなければ「強さ」がいちばん高い馬）で、' +
      '勝つ確率が1位とは限りません。○▲△と表の並びは勝つ確率の高い順です' +
      '（僅差だと順番が前後することがあります）。</div>';
  // スマホでは 実力の点数 と 上げ下げ の2列を隠す(2026-08-02改訂)。
  //   ・「上げ下げ」だけ残すと基準の総合点が見えず増減の意味が読めないため、
  //     残すのは最終評価である「前日の総合点」にする(印の並び順とも対応する)。
  //   ・実力の点数と上げ下げは差分関係(総合点 = 実力 + 上げ下げ)なので、
  //     両方隠せば整合する(片方だけ残すと引き算の相手が無い状態になる)。
  //   ・列には固定クラス(col-drop)を振る。nth-child は 調教列・オッズ列の有無で
  //     位置がずれて壊れるため使わない。
  //   ・見出しはスマホだけ短縮する(幅を食っているのはデータでなく見出し語のため)。
  //     全角の長い見出しと短縮版を両方入れ、CSSで出し分ける(CSPでインラインstyle不可)。
  var h2 = function (full, short) {
    return '<span class="lbl-full">' + full + '</span><span class="lbl-short">' + short + '</span>';
  };
  html += '<div class="tablewrap"><table>';
  html += '<tr><th>印</th><th class="c uma">番</th><th>馬名</th>' + (hasChokyo ? '<th>調教</th>' : '') +
          '<th class="num">' + h2('勝つ確率', '勝率') + '</th>' +
          '<th class="num">' + h2('3着内に入る率(推定)', '3着内') + '</th>' +
          (SHOW_POINTS ? '<th class="num col-drop">実力の点数</th>' +
          '<th class="num">' + h2('前日の総合点', '総合点') + '</th>' +
          '<th class="num col-drop">条件による上げ下げ</th>' : '') +
          (hasOdds ? '<th class="num">オッズ</th>' : '') + '</tr>';
  rows.forEach(function (r) {
    var sw = swaps[r.name] ? ' ⇅' : '';
    // 脚質は不明なことが多い(運用日はparquet未収録)。不明なら括弧ごと出さない
    var style = (r.style && r.style !== '—') ? '(' + esc(r.style) + ')' : '';
    html += '<tr>';
    html += '<td class="c">' + esc(r.mark || '') + '</td>';
    // 馬番。実際に馬券を買うときに必要なので馬名の前に置く(競馬新聞と同じ 印→番→馬名)
    html += '<td class="c uma">' + esc(r.umaban || '') + '</td>';
    // 騎手名（2026-10-04〜。make_commands の出馬表から。無い予想は出さない）
    html += '<td>' + esc(r.name) + (kNames.indexOf(r.name) >= 0 ? ' <span title="検証中の注目（買いの合図ではありません）">🔍</span>' : '') + style + sw + (r.jockey ? ' <span class="jk">' + esc(r.jockey) + '</span>' : '') + hintLine(r) + '</td>';
    if (hasChokyo) {
      if (r.chokyo_rank !== undefined) {
        var ck = r.chokyo_rank || {pct: 999, n: 0, rank: 0, loc: '', kind: '', days: 14};
        var pTxt = function (v) { return v < 0.1 ? '0.1%未満' : (v < 1 ? v.toFixed(1) : Math.round(v)) + '%'; };
        // 終い（その1本の最後の1F、同じ母数の中の順位）。2026-10-17〜
        // 効くのは終い（SHIMAI_20261016 追記）なので終いを先に出す
        var mainTxt = ck.f1_pct !== undefined ? '終い上位' + pTxt(ck.f1_pct) + '・全体上位' + pTxt(ck.pct) : '上位' + pTxt(ck.pct);
        // 全体が上位5%以内でも終いが甘い馬は普通の調教の馬と同じ（SHIMAI_20261016: 終い15%超で3着内19〜20%、40%超は市場比−1.6/−3.7pt）
        var amai = (ck.f1_pct !== undefined && ck.pct <= 5 && ck.f1_pct > 15)
          ? ' <span class="jk">（終い甘め' + (ck.f1_pct > 40 ? '・割引' : '') + '）</span>' : '';
        html += '<td class="seihai">' + ckStar(r) + (ckShow(r) ? esc(mainTxt) + amai +
                '<br><span class="jk">' + esc(ck.loc + ck.kind + ' ' + (ck.days || 14) + '日間 ' + ck.n.toLocaleString() + '本中 ' + (ck.f1_rank !== undefined ? '終い' + ck.f1_rank.toLocaleString() + '位・' : '') + '全体' + ck.rank.toLocaleString() + '位') + '</span>' : '') + '</td>';
      } else {
        html += '<td class="seihai">' + esc(shortChokyo(r.chokyo)) + '</td>';   // 2026-10-16 以前の予想（倍率の表示）
      }
    }
    html += '<td class="num">' + pct(r.mc_win) + '</td>';
    html += '<td class="num">' + pct(r.top3_est) + '</td>';
    if (SHOW_POINTS) {
      html += '<td class="num col-drop">' + num(r.jitsuryoku) + '</td>';
      html += '<td class="num">' + num(r.zenjitsu) + '</td>';
      html += '<td class="num col-drop">' + signed(r.adjust) + '</td>';
    }
    if (hasOdds) html += '<td class="num">' + (r.odds === null || r.odds === undefined ? '—' : num(r.odds, 1)) + '</td>';
    html += '</tr>';
  });
  html += '</table></div>';
  // 信頼・注意の一言（horse_hints.py、2026-11-29〜）。印と確率は変えていない読み物
  if (rows.some(function (r) { return r.hints && r.hints.length; })) {
    html += '<div class="note">🛡️信頼・⚠️注意 ＝ 2022〜26年の集計で、このシステムの同じ順位の馬より3着内が来やすい（来にくい）型。' +
            '印と確率は変えていません（入れ替えて買うと当たりは上がらなかったので、目安の一言です）。</div>';
  }
  // 説明はその列が見えている時だけ出す(スマホでは列ごと隠すので注記も隠す)
  // 2026-09 に本体へ足した項(V9.1 時計・V9.2 新馬の血統・V9.3 前走内容・V9.4 騎手の強さ・
  // V9.5 戦績と条件替わり)も adjust(=前日の総合点−実力の点数)に入るため、説明を追記した。
  if (SHOW_POINTS) html += '<div class="note col-drop">「条件による上げ下げ」＝ 前日の総合点 − 実力の点数。' +
          '調教の動き・想定される展開・枠順と脚質の相性・騎手や厩舎の傾向などをまとめた増減です。' +
          '2026年9月26日以降の予想からは、時計・前走の内容・騎手の過去1年の成績・これまでの戦績と条件替わり' +
          '（新馬戦は血統も）も加えています。</div>';
  if (hasSwap) {
    // ⇅ はスマホでも残す(順位が動いたという情報自体は有効で、動かした要因の
    // 調教は同じ表に見えている)。ただしスマホでは「実力の点数」列が無く
    // 「実力の順位と」と書いても確かめられないので、説明文だけ言い換える。
    html += '<div class="note">' +
            '<span class="lbl-full">⇅ = 実力の点数の順位と前日の総合点の順位が3つ以上入れ替わっている馬</span>' +
            '<span class="lbl-short">⇅ = 調教・展開・前走の内容などの評価で、素の実力から順位が3つ以上動いた馬</span>' +
            '</div>';
  }
  return html;
}

/* 学習プロファイルの見出し(cell)は内部表記
   「{場コード1文字}{芝/ダ}{距離}・{TIER}」 で来る(format_prediction._learning_profile)。
   TIER は format_prediction._get_tier_local の戻り値で、実データに出る race_class
   (未勝利 / 1勝 / 2勝 / 3勝 / OP / オープン / 重賞名)では次のとおり(2026-07-27 実測):
     MAIDEN   ← 未勝利・新馬
     STANDARD ← 1勝・2勝
     ELITE    ← 3勝・OP・オープン・G1/G2/G3
   UNKNOWN も戻り値にあるため、未知の値はそのまま出す(勝手に言い換えない)。 */
var TIER_JA = {
  'MAIDEN': '未勝利・新馬クラスのデータ',
  'STANDARD': '1〜2勝クラスのデータ',
  'ELITE': '3勝クラス〜オープン・重賞のデータ',
  'UNKNOWN': 'クラス区分なしのデータ'
};
function plainCell(cell) {
  var s = String(cell || '');
  var i = s.lastIndexOf('・');
  if (i < 0) return esc(s);
  var head = s.slice(0, i), tier = s.slice(i + 1);
  // 先頭1文字の場コードを正式名に(中/名 の取り違えが目で分かるように)
  var full = CODE_TO_NAME[head.charAt(0)];
  if (full) head = full + ' ' + head.slice(1);
  return esc(head) + '・' + esc(lookup(TIER_JA, tier, tier));
}

/* 展開予想図(2026-09-27〜・買い目のあるレース＝勝負・慎重の買い)。隊列の予想を JRA の通過順の書き方で出す参考表示。
   計算は競馬リポジトリの formation_predict.py(本体とは独立)。的中の根拠ではないことと、当たり具合の目安を必ず添える。
   data.json の formation が無い予想(それ以前・買い目なし)では何も出さない。 */
function renderFormation(d) {
  var f = d.formation;
  if (!f || !f.first || !f.last) return '';
  var byNo = {};
  (d.horses || []).forEach(function (x) { if (x.umaban) byNo[x.umaban] = x.name; });
  var nm = function (u) { return esc(u) + '番' + (byNo[u] ? ' ' + esc(byNo[u]) : ''); };
  var html = '<details class="formation"><summary>展開予想図（参考・隊列の予想）</summary>';
  html += '<pre class="formation-fig">' +
          '1角(最初のコーナー)  ' + esc(f.first) + '\n' +
          '4角(最後のコーナー)  ' + esc(f.last) + '</pre>';
  // 馬ごとの表: 予想の番手(1=先頭)で並べる。通過順の文字列だけでは読みづらいため(2026-09-27)
  var fh = (f.horses || []).slice();
  if (fh.length) {
    var rk = function (key) {
      var m = {};
      fh.slice().sort(function (a, b) { return a[key] - b[key]; }).forEach(function (x, i) { m[x.umaban] = i + 1; });
      return m;
    };
    var r1 = rk('first'), r4 = rk('last');
    var wide = {}; (f.wide || []).forEach(function (u) { wide[u] = true; });
    var mk = {}; (d.horses || []).forEach(function (x) { if (x.umaban) mk[x.umaban] = x.mark || ''; });
    fh.sort(function (a, b) { return r1[a.umaban] - r1[b.umaban]; });
    html += '<div class="tablewrap"><table><tr><th>1角の予想番手</th><th>馬番</th><th>印</th><th>馬名</th><th>4角の予想番手</th><th>4角</th></tr>';
    fh.forEach(function (x) {
      var mv = r1[x.umaban] - r4[x.umaban];
      html += '<tr><td>' + r1[x.umaban] + '</td><td>' + esc(x.umaban) + '</td><td>' + esc(mk[x.umaban] || '') + '</td><td>' +
              esc(byNo[x.umaban] || '') + '</td><td>' + r4[x.umaban] + (mv >= 2 ? ' ↑' : (mv <= -2 ? ' ↓' : '')) + '</td><td>' +
              (wide[x.umaban] ? '外を回りやすい' : '') + '</td></tr>';
    });
    html += '</table></div>';
    html += '<div class="note">↑↓ = 1角から4角で予想の番手が2つ以上上がる/下がる馬。</div>';
  }
  html += '<div class="line">逃げそうな馬: ' + nm(f.leader) +
          (f.leader_2nd ? '　（次に前へ行きそうな馬: ' + nm(f.leader_2nd) + '）' : '') + '</div>';
  if ((f.wide || []).length) {
    html += '<div class="line">4角で外を回る可能性が高めの馬: ' + f.wide.map(nm).join('・') + '</div>';
  }
  if ((f.no_hist || []).length) {
    html += '<div class="line note">位置取りの記録が無い馬（予想が特に不確か）: ' + f.no_hist.map(function (u) { return esc(u) + '番'; }).join('・') + '</div>';
  }
  html += '<div class="note">読み方: 左ほど前、数字は馬番。( ) は並んで走る組（4角は内→外の順）、「-」は少し離れる。<br>' +
          '※ 各馬の過去の位置取り・枠順・距離・コースの傾向から作った予想で、この予想の買い目の根拠ではありません。<br>' +
          '※ ' + esc(f.accuracy_note || '') + '</div>';
  if (SHOW_REPLAY && f.replay) {
    // 展開を再生（参考）: 押した時だけ replay.js と courses.json を読み込む（予想だけ・実際の結果は含まない）
    var key = 'rp' + (++RP_SEQ);
    RP_DATA[key] = d;
    html += '<div class="rp-open-wrap"><button type="button" class="rp-open" data-rp="' + key + '">▶ 展開を再生（参考）</button></div>' +
            '<div class="rp-host" data-rp-host="' + key + '"></div>';
  }
  html += CLOSE_LINK + '</details>';
  return html;
}

/* 展開を再生（参考）: renderFormation が data.json をここに預け、ボタンで replay.js を読み込んで開く(2026-09-27) */
var RP_SEQ = 0, RP_DATA = {}, RP_LOADING = null;
/* 2026-12-08: 再生のボタンは出さない（ユーザー判断。部品 replay.js は残す。true で元に戻る） */
var SHOW_REPLAY = false;
/* replay.js を直したら上げる（ブラウザに残った古い版を読まないように） */
var RP_JS_VER = '25';
function loadReplayJs() {
  if (window.KeibaReplay) return Promise.resolve();
  if (RP_LOADING) return RP_LOADING;
  RP_LOADING = new Promise(function (res, rej) {
    var s = document.createElement('script'); s.src = 'replay.js?v=' + RP_JS_VER; s.onload = res; s.onerror = rej; document.head.appendChild(s);
  });
  return RP_LOADING;
}
document.addEventListener('click', function (ev) {
  var btn = ev.target && ev.target.closest ? ev.target.closest('.rp-open') : null;
  if (!btn) return;
  var key = btn.getAttribute('data-rp'), host = document.querySelector('[data-rp-host="' + key + '"]');
  if (!host) return;
  if (host.getAttribute('data-open') === '1') { host.innerHTML = ''; host.removeAttribute('data-open'); btn.textContent = '▶ 展開を再生（参考）'; return; }
  host.setAttribute('data-open', '1'); btn.textContent = '✕ 再生を閉じる';
  loadReplayJs().then(function () { window.KeibaReplay.open(host, RP_DATA[key]); })
    .catch(function () { host.textContent = '再生の部品を読み込めませんでした。'; });
});

function renderLearningProfile(lp) {
  if (!lp || !lp.available) return '<div class="note">計算のクセ: このレース用のデータがありません</div>';
  var parts = (lp.systems || []).map(function (s) {
    if (s.pinned) return esc(s.label) + '[固定' + num(s.pin, 1) + ']';
    return esc(s.label) + esc(s.bars);   // bars も data.json 由来 → 素通しにしない
  });
  var html = '<div class="learn-profile">📊 <b>このレースの計算のクセ</b>（' + plainCell(lp.cell) +
             '・作成日' + esc(lp.build_date) + '）<br>';
  html += '<span class="bars">　' + parts.join('　') + '</span><br>';
  html += '<span class="note">※ バーが多い＝その項目を大きく計算に使った、というだけの目安です。' +
          '数字の大小が「当たりやすさ」を保証するものではありません。</span></div>';
  return html;
}

/* 🎯 自信上位（2026-10-18〜）: 勝つ確率1位の馬の勝つ確率が45%以上のレース。v5（B-2 v5）の予想だけ（確率の出方が変わったため）。
   過去（2024〜26、v5、年ごとに確かめ）: 該当はレースの約8%、その馬の勝率 約52%・3着以内 約88%。ほぼ1番人気で配当は安め。表示だけ・買い目は変えない。 */
var CONF_TH = 0.45;
/* 新馬戦（2026-10-21〜の注意書き。血統項ありの過去 898R で ◎3着内 55.6% / 1番人気 73.2%。実予想 11R でも 45% / 73%） */
function isShinba(d) {
  var rc = String(((d && d.header) || {}).race_class || '');
  return rc.indexOf('新馬') >= 0 || rc.indexOf('メイクデビュー') >= 0;
}
/* OP以上のハンデ戦（2026-10-20〜、出馬表の「ハンデ」から。exp_handicap.py: 1番人気の勝率 17〜19%・勝ち馬の34%が6番人気以下、
   v5 の◎の3着内 37〜46%で見込みより低い）。🎯自信上位は付けず、カードに注意を出す。 */
function isOpHandicap(d) {
  var rc = String(((d && d.header) || {}).race_class || '');
  return !!(d && d.race && d.race.handicap) && /OP|オープン|G1|G2|G3|リステッド|\(L\)/.test(rc);
}
function confPick(d) {
  var dc = ((d && d.model) || {}).display_calib || {};
  if (!dc.b2v5 || isOpHandicap(d)) return null;
  var top = null;
  (d.horses || []).forEach(function (h) { if (h.mc_win != null && (!top || h.mc_win > top.mc_win)) top = h; });
  // 2026-11-29〜（本体 V9.8.15、重賞以外）: ◎と勝つ確率は B-2 v8、🎯に入れるかは v7 の確率（conf_win）で決める
  var hs = d.horses || [];
  if (top && hs.length && hs.every(function (h) { return h.conf_win != null; }))
    return Math.max.apply(null, hs.map(function (h) { return h.conf_win; })) >= CONF_TH ? top : null;
  return (top && top.mc_win >= CONF_TH) ? top : null;
}

/* 🛡️ ◎の前走が上がり最速（2026-11-29〜、HINT_SELECT_V8_20261129）。B-2 v8 の年 walk-forward 2024〜26:
   自信上位10%で ◎3着内 91.4%（年 94/87/96）vs 一言なし 84.1%、自信上位20%で 87.0%（89/84/88）vs 76.6%。
   ⚠️（前走逃げ切り・半年休み）の付いた◎は除く。印・確率・買い目は変えない */
var CONF2_TH = 0.35;   // 自信上位20%相当（2026-10-18〜の公開済み予想で ◎の勝つ確率 0.35 以上が約2割。🎯の 0.45 は約7%）
function topHorse(d) {
  var top = null;
  (d.horses || []).forEach(function (h) { if (h.mc_win != null && (!top || h.mc_win > top.mc_win)) top = h; });
  return top;
}
function shieldTop(d) {
  var t = topHorse(d), hs = (t && t.hints) || [];
  var ag = hs.some(function (x) { return x.code === 'agari1'; }), warn = hs.some(function (x) { return x.kind === 'warn'; });
  return (ag && !warn) ? t : null;
}
function confShield(d) { return confPick(d) && shieldTop(d) ? shieldTop(d) : null; }
// 試験運用（2026-11-29〜）: 🎯ではないが ◎の確率が自信上位20%相当で、◎に🛡️上がり最速
function trialShield(d) {
  var dc = ((d && d.model) || {}).display_calib || {};
  if (!dc.b2v5 || isOpHandicap(d) || isShinba(d) || confPick(d)) return null;
  var t = shieldTop(d);
  // 研究（HINT_SELECT_V8）の自信は v8 の勝つ確率（= 表示の勝つ確率 mc_win）なので、ここは conf_win（v7）でなく mc_win で見る
  return (t && t.mc_win >= CONF2_TH) ? t : null;
}

/* 検証中の注目（2026-10-17〜、METRIC_GAP_20261017）。調教の順位がある予想だけ。
   ① 強さ1位かつ持ち時計1位 × 調教の終い上位1%以内、② 上がり1位 × 終い上位0.3%以内。表示だけ。 */
function kenshoPicks(d) {
  var rk = d.rankings, hs = d.horses || [];
  if (!rk || !hs.some(function (h) { return h.chokyo_rank !== undefined; })) return [];
  // 1位は表示の順どおり先頭の1頭だけ（data.json の値は小数1桁に丸めてあるので、同じ値に見えても先頭が本当の1位）
  var tops = function (lst) { return lst && lst.length ? [lst[0].name] : []; };
  var sT = tops(rk.strength), tT = tops(rk.time), aT = tops(rk.agari);
  var pTx = function (v) { return v < 0.1 ? '0.1%未満' : (v < 1 ? v.toFixed(1) : Math.round(v)) + '%'; };
  var out = [];
  hs.forEach(function (h) {
    var c = h.chokyo_rank;
    if (!c || c.f1_pct === undefined) return;
    if (sT.indexOf(h.name) >= 0 && tT.indexOf(h.name) >= 0 && c.f1_pct <= 1)
      out.push({name: h.name, umaban: h.umaban, kind: 1, label: '強さ1位・持ち時計1位・調教の終い上位' + pTx(c.f1_pct),
                past: '過去の同じ条件の馬は 1着 約35%・3着以内 約7割。人気になりやすい'});
    if (aT.indexOf(h.name) >= 0 && c.f1_pct <= 0.3)
      out.push({name: h.name, umaban: h.umaban, kind: 2, label: '上がり1位・調教の終い上位' + pTx(c.f1_pct),
                past: '過去の同じ条件の馬は 1着 約26%・3着以内 約5割'});
  });
  return out;
}

/* くわしい数字(競馬に詳しい方向け)。
   以前は開発用の生値(較正温度T・bet_tier・overlap 等)を並べていたが、開こうとする
   読み手に価値が薄いので平文に入れ替えた(2026-07-27)。内部識別子は出さない。 */
function renderDetail(d, rawReason) {
  var se = d.seihai || {}, g = d.gap || {};
  var html = '<div class="note">';

  // 2026-10-12〜: 強さ・持ち時計・上がりの上位4頭（表示だけ。判定は従来どおり上位2頭の重なり）
  var rk = d.rankings;
  if (rk) {
    var fmt = function (lst) {
      return (lst || []).map(function (x, i) {
        return (i + 1) + '位 ' + (x.umaban ? esc(x.umaban) + '番 ' : '') + esc(x.name);
      }).join('　');
    };
    // 上位4頭の一覧は 2026-11-10〜 出さない（1つだけ1位の馬は人気どおり: exp_triple_tiers。重なる馬だけ下に出す）
    if (SHOW_RANK_LISTS) {
      html += '「強さ」上位4頭: ' + (fmt(rk.strength) || '—') + '<br>';
      html += '「持ち時計」上位4頭: ' + (rk.time ? fmt(rk.time) : '測れず（過去の記録がある馬が少ない）') + '<br>';
      html += '「上がり」上位4頭: ' + (rk.agari ? fmt(rk.agari) : '測れず（過去の記録がある馬が少ない）') + '<br>';
    }
    if (rk.time && rk.agari) {
      var top3 = function (lst) { return (lst || []).slice(0, 3).map(function (x) { return x.name; }); };
      var t = top3(rk.time), a = top3(rk.agari);
      var all3 = top3(rk.strength).filter(function (n) { return t.indexOf(n) >= 0 && a.indexOf(n) >= 0; });
      // 全部1位／全部2位以内／全部3位以内（2021〜26 の3着内 65%／57%／51%、平均22%。exp_triple_tiers）
      var worst = function (n) { return Math.max(top3(rk.strength).indexOf(n), t.indexOf(n), a.indexOf(n)) + 1; };
      if (all3.length) html += '強さ・時計・上がりが全部上位: ' + all3.map(function (n) {
        var w = worst(n); return '<b>' + esc(n) + '</b>（' + (w === 1 ? '全部1位' : '全部' + w + '位以内') + '）';
      }).join('・') + '<br><span class="dim">全部そろう馬は過去 3着内 全部1位 約65%・2位以内 約57%・3位以内 約51%（平均は22%）。人気にもほぼ入っています。</span><br>';
    }
    // 2026-10-17〜: 検証中の注目（METRIC_GAP_20261017。表示だけ・買い目の判定には使わない）
    var kp = kenshoPicks(d);
    if (kp.length) {
      html += '🔍 検証中の注目: ' + kp.map(function (k) {
        return (k.umaban ? esc(k.umaban) + '番 ' : '') + '<b>' + esc(k.name) + '</b>：' + esc(k.label) + '<span class="dim">（' + esc(k.past) + '）</span>';
      }).join('<br>　') + '<br>' +
      '<span class="dim">2021〜26年のデータで良かった組み合わせを、これからのレースで確かめている途中です。買いの合図ではありません（買い目の判定には使っていません）。</span><br>';
    }
    html += '<span class="dim">「上がり」は過去のレースの最後の3ハロンの速さから独自に推定した指標で、表示だけ（買い目の判定には使っていません）。</span><br>';
  }
  // 「強さ」「持ち時計」の上位2頭と、その重なり(旧 gap内訳)
  var eloTop = (g.elo_top2 || []).map(esc).join('・');
  if (!rk) html += '「強さ」上位2頭 = ' + (eloTop || '—');
  if (g.v27_missing) {
    if (!rk) html += '　／　「持ち時計」= 測れず（' + esc(soften(g.v27_reason || 'データ不足')) + '）<br>';
  } else {
    html += rk ? '判定に使う「強さ」と「持ち時計」の上位2頭の重なり: ' + esc(g.overlap) + '頭<br>'
               : '　／　「持ち時計」上位2頭 = ' + ((g.v27_top2 || []).map(esc).join('・') || '—') +
                 '　／　重なり ' + esc(g.overlap) + '頭<br>';
    html += '<span class="dim">2頭とも同じ＝評価が一致、0頭＝食い違い（食い違いは買いません）。</span><br>';
    // 2026-10-10: 本体の予想表の「時計」(本体の V27)とは作り方が違うことを明記（features_export の V27＝判定の基準 15/8 を決めた数字）
    html += g.time_kind === 'time2'
      ? '<span class="dim">「持ち時計」は直近5走の時計（勝ち馬とのタイム差と、その日の馬場の速さを除いた走破タイム）を新しいレースほど重く平均した指数で、🌈特別サインの判定と同じものです（2026年10月13日以降の予想）。上がりは含みません。</span><br>'
      : '<span class="dim">「持ち時計」はこの判定のためにレース当日の時点で計算し直した値です。予想の計算の中の時計の点数とは少し違い、上がりは含みません。</span><br>';
  }

  // 特別サインが点いた時だけ、その中身(加点の内訳)を出す
  if (se.fired) {
    html += '特別サインの加点: 調教 ' + signed(se.c_buff) + ' ／ 展開 ' + signed(se.p_buff) +
            ' ／ 枠 ' + signed(se.b_buff) +
            '　（実力の点数での順位: ' + esc(se.raw_elo_rank) + '番手）<br>';
  }

  // 判定ラベルを置き換えている事実は隠さない(1行だけ・平文)
  html += '<span class="dim">※判定の表示は買い目の有無に合わせています。</span>';
  html += '</div>';
  return html;
}

/* ---------- 最新予想の簡単なカード（2026-11-10〜） ----------
   総括（race_story.py の読み物）がある予想は「判定（一言）・印の馬・買い目・総括」だけを出し、
   ほかの中身（判定の理由・各馬の表・比較材料・結果など今までのカード）は「もっと見る」に畳む。
   総括が無い予想（過去の予想）は今までどおり renderVerdictCard。 */
var CARD_MARKS = ['◎', '○', '▲', '△'];
// このレースだけの見立て（2026-11-29 ジャパンC〜）: 外国馬が多いなど、いつもの計算で測れないレースは表の確率を見立てに差し替え、その旨を出す
function specialNote(d) {
  var sp = d.special || {};
  return sp.note ? '<div class="line">ℹ️ このレースだけの見立て: <span class="note">' + esc(sp.note) + '</span></div>' : '';
}
function hasSokatsu(d) { return !!(d.story && d.story.sections && (d.story.sections['総括'] || []).length); }
function shortVerdictLine(d) {
  var av = actionVerdictOf(d), tags = [];
  if (isShinba(d)) tags.push('新馬戦');
  if (isOpHandicap(d)) tags.push('OP以上のハンデ戦');
  if (confPick(d)) tags.push(confShield(d) ? '🎯🛡️自信上位' : '🎯自信上位');
  if (trialShield(d)) tags.push('🛡️試験運用');
  if ((d.seihai || {}).fired) tags.push('🌈特別サイン');
  return '<span class="' + av.cls + '">' + esc(av.label) + '</span>' +
         (tags.length ? ' <span class="note">' + tags.map(esc).join('・') + '</span>' : '');
}
function markTable(d) {
  var hs = (d.horses || []).filter(function (h) { return CARD_MARKS.indexOf(h.mark) >= 0; })
    .sort(function (a, b) { return CARD_MARKS.indexOf(a.mark) - CARD_MARKS.indexOf(b.mark); });
  if (!hs.length) return '';
  return '<table class="demo-marks"><tr><th>印</th><th>番</th><th>馬名</th><th>勝つ確率</th><th>3着内</th></tr>' +
    hs.map(function (h) {
      return '<tr><td>' + esc(h.mark) + '</td><td class="num">' + esc(h.umaban || '') + '</td><td>' + esc(h.name) + hintLine(h) +
             '</td><td class="num">' + pct(h.mc_win) + '</td><td class="num">' + pct(h.top3_est) + '</td></tr>';
    }).join('') + '</table>' +
    (hs.some(function (h) { return h.hints && h.hints.length; })
      ? '<div class="note">🛡️信頼・⚠️注意 ＝ このシステムの同じ順位の馬より3着内が来やすい（来にくい）型（2022〜26年の集計）。印と確率は変えていません。</div>' : '');
}
// 買い目をやさしい言葉に（2026-11-10〜）: 何を買うか・何が起きれば当たりか・過去どのくらい当たったか・当日のオッズでやめる条件
var BET_HIT = {
  '単勝': '1着なら当たり', '複勝': '3着までに入れば当たり',
  '馬連': '2頭で1着・2着を占めれば当たり（順番は問わない）', '馬単': 'この順番で1着・2着なら当たり',
  '3連複': '3頭で1〜3着を占めれば当たり（順番は問わない）', '3連単': 'この順番で1〜3着なら当たり'
};
function plainBets(d) {
  var U = {};
  (d.horses || []).forEach(function (h) { U[h.name] = h.umaban; });
  var tag = function (n) { return (U[n] ? U[n] + '番 ' : '') + n; };
  var items = [];
  (d.bets || []).forEach(function (b) {
    b = String(b);
    if (/買い目なし|参考・買わない|^🚫/.test(b)) return;
    var m = b.match(/(複勝|単勝|馬連|ワイド|馬単|3連複|3連単)\s+([^\s(（]+)/);
    if (!m) return;
    var hs = m[2].split(/[-・×]/).filter(function (x) { return x; });
    var box = m[2].indexOf('・') >= 0;
    var kind = m[1], hit = BET_HIT[kind];
    if (kind === 'ワイド') hit = box ? hs.length + '頭のうち2頭が3着までに入れば当たり（2頭以上なら複数当たる）' : '2頭とも3着までに入れば当たり';
    var what = hs.map(function (n) { return '<b>' + esc(tag(n)) + '</b>'; }).join(box ? '・' : ' と ') + ' の' + kind + (box ? '（' + hs.length + '頭の組み合わせを全部）' : '');
    var pm = b.match(/(?:的中|当たり)[約~〜]*(\d+)%/), past = '';
    if (pm) { var k = Math.round(Number(pm[1]) / 10); past = k >= 1 ? '過去は10回に' + k + '回くらい当たり' : '過去は当たりが10回に1回より少ない'; }
    var line = what + '<br><span class="note">' + esc(hit) + (past ? '。' + esc(past) : '') + '</span>';
    var om = b.match(/単勝が([\d.]+)倍以上の時だけ/);
    if (om) line += '<br><span class="note">→ 発走の直前に <b>' + esc(tag(hs[0])) + '</b> の単勝オッズを見て、' + esc(om[1]) + '倍より低ければこの' + kind + 'はやめる</span>';
    items.push('<li>' + line + '</li>');
  });
  if (!items.length) return '';
  // やめる目安（軸の単勝8倍以上）は当日チェックに入れる（dayCheck）
  return '<div class="bet">買い目:</div><ul class="plain-bets">' + items.join('') + '</ul>';
}
function renderCompactCard(d, idx) {
  var h = d.header || {}, av = actionVerdictOf(d);
  var html = '<div class="verdict-block' + (av.kind === 'bet' ? '' : ' vb-skip') + '"' +
             (idx === undefined ? '' : ' id="' + esc(raceAnchor(idx)) + '"') + '>';
  var post = (d.race || {}).post_time;   // 発走時刻（2026-11-13 の予想から）
  html += '<div class="rid">▼ ' + esc(raceTitle(d)) + (post ? ' <span class="post-time">' + esc(post) + '発走</span>' : '') +
          '　' + esc(h.surface) + dist(h.distance) + ' ' + esc(h.race_class) + '</div>';
  html += '<div class="line">判定: ' + shortVerdictLine(d) + '</div>';
  html += specialNote(d);
  html += markTable(d);
  if (av.kind === 'bet') html += plainBets(d);
  html += dayCheck(d, av.kind === 'bet');
  html += onsiteBlock(d);
  html += '<div class="commentary story"><div class="commentary-h">総括</div>' +
          d.story.sections['総括'].map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('') +
          '<div class="note">※ ' + ((d.special || {}).note ? 'いつもの計算と見立てを合わせて書いた予想記事です。買い推奨には入れていません。' : '過去のデータから書いた読み物です。予想の印・確率には使っていません。') + '</div></div>';
  // 今までのカードを丸ごと畳む（外枠の verdict-block はレースの切り替えが数えるので名前を変える）
  // 中身は開いた時に作る（2026-11-11。全レース分の表を最初に作ると重い）→ fillMore
  html += '<details class="demo-more" data-more="' + (idx === undefined ? '' : idx) + '"><summary>もっと見る（判定の理由・各馬の表・比較材料・結果）</summary>' +
          (idx === undefined ? fullCard(d) : '<p class="note">読み込み中…</p>') + '</details>';
  return html + '</div>';
}
/* 当日チェック（2026-11-11）: 馬体重の発表・取消・馬場を、自分で確かめて決める所。
   体重の目安は race_story.day_check（研究で両期に再現したものだけ・どれも「少し割り引く」程度） */
function firstBetHorse(d) {
  var r = null;
  (d.bets || []).some(function (b) {
    b = String(b);
    if (/買い目なし|参考・買わない|^🚫/.test(b)) return false;
    var m = b.match(/(複勝|単勝|馬連|ワイド|馬単|3連複|3連単)\s+([^\s(（]+)/);
    if (!m) return false;
    r = m[2].split(/[-・×]/).filter(function (x) { return x; })[0];
    return true;
  });
  return r;
}
function dayCheck(d, isBet) {
  var lines = ((d.story || {}).check || []).slice();
  // 買い目の軸（◎と別の馬のこともある）。軸が取り消したら見送り
  var an = isBet ? betAxis(d) : null;
  var ax = (d.horses || []).filter(function (h) { return h.name === an; })[0];
  // やめる目安（plainBets から移した。2026-11-11）: 買い目の最初の馬の単勝が8倍以上なら買わない
  var first = isBet ? firstBetHorse(d) : null, fh = (d.horses || []).filter(function (h) { return h.name === first; })[0];
  if (fh) lines.push('やめる目安: 発走の直前に ' + (fh.umaban ? fh.umaban + '番 ' : '') + fh.name + ' の単勝オッズが8倍以上なら、このレースは買わない。');
  if (ax) lines.push((ax.mark || '') + ax.name + '（' + ax.umaban + '番・買い目の軸）が取消になったら、このレースは見送り。買い目のほかの馬の取消は、その馬を含む馬券だけ返ってくる。');
  var bb = String(((d.header || {}).baba) || '').split('_')[0];
  if (bb) lines.push('予想は' + bb + '馬場の前提。当日の馬場が変わっていたら' +
                     (((d.story || {}).sections || {})['道悪'] ? '、もっと見るの「道悪」の材料も見て。' : '、印と確率は前日の馬場で出したものと思って見て。'));
  if (!lines.length) return '';
  return '<details class="day-check"' + (isBet ? ' open' : '') + '><summary>当日チェック（馬体重は発走の約70分前に発表）</summary><ul>' +
         lines.map(function (t) { return '<li>' + esc(t) + '</li>'; }).join('') + '</ul></details>';
}
/* 現地メモ（2026-12-27〜、onsite_info.py）: 競馬場で見る用。流れ別の見込み・コースの4角の位置・馬体重・騎手のここでの成績。印・確率・買い目には入れていない */
function onsiteBlock(d) {
  var o = d.onsite;
  if (!o) return '';
  var html = '<details class="day-check onsite"><summary>現地メモ（' + (o.flow ? '流れ・' : '') + 'コース・馬体重・騎手）</summary>';
  (o.course || []).forEach(function (t) { html += '<p class="note">' + esc(t) + '</p>'; });
  var f = o.flow;
  if (f) {
    (f.lines || []).forEach(function (t) { html += '<p class="note">' + esc(t) + '</p>'; });
    var top = f.rows.slice().sort(function (a, b) { return Math.max.apply(null, b.p) - Math.max.apply(null, a.p); }).slice(0, 8);
    html += '<div class="tablewrap"><table class="dm-tbl"><tr><th class="c uma">番</th><th>勝つ見込み</th><th class="num">遅い</th><th class="num">ふつう</th><th class="num">速い</th></tr>' +
      top.map(function (r) {
        var m = Math.max.apply(null, r.p), sp = m - Math.min.apply(null, r.p);
        return '<tr><td class="c uma">' + esc(r.u) + '</td><td class="wrapcell">' + esc((r.mark || '') + r.name) + '</td>' +
          r.p.map(function (v) { var s = (v * 100).toFixed(0) + '%'; return '<td class="num">' + (sp >= 0.015 && v === m ? '<b>' + s + '</b>' : s) + '</td>'; }).join('') + '</tr>';
      }).join('') + '</table></div>';
  }
  var rows = (o.rows || []).slice().sort(function (a, b) { return a.u - b.u; });
  html += '<div class="tablewrap"><table class="dm-tbl"><tr><th class="c uma">番</th><th>馬名・騎手（ここでの成績）</th><th class="num">前走の体重</th></tr>' +
    rows.map(function (r) {
      var g = r.good, j = r.jk;
      return '<tr><td class="c uma">' + esc(r.u) + '</td><td class="wrapcell">' + esc((r.mark || '') + r.name) +
        (j ? '<br><span class="jk">' + esc(j[0]) + (j[1] ? ' ' + j[1] + '走 ' + j[2] + '勝・3着内' + j[3] + (j[1] >= 20 ? '（人気どおりなら' + Math.round(j[4]) + '）' : '') : ' このコースは直近3年で初めて') + '</span>' : '') + '</td>' +
        '<td class="num">' + (r.wt ? r.wt + 'kg' : '—') + (g ? '<br><span class="jk">3着内の時 ' + (g[0] === g[1] ? g[0] : g[0] + '〜' + g[1]) + '</span>' : '') +
        (r.weeks >= 10 ? '<br><span class="jk">' + r.weeks + '週ぶり</span>' : '') + '</td></tr>';
    }).join('') + '</table></div>';
  html += '<p class="note">※ ' + (f ? '流れ別の数字は、遅い流れで前の馬が得をする過去の傾向から出した目安。' : '') + '騎手は同じ競馬場・同じ距離の直近3年。印と買い目には使っていません。</p>';
  return html + '</details>';
}

/* 「もっと見る」の中身（2026-12-09〜。旧: renderVerdictCard の流用）。数字と表を主役に: 比較材料は馬ごとの短い札にして表の中へ（行を押すと元の文）、
   調教は 🌟・終い・全体の順位、印なしの🌟は実績の3着内、説明・注記は「表の見方・注記・くわしい数字」1つに畳む。 */
// 印なしの🌟の実績（exp_unmarked_chokyo.py、2024〜26・8頭以上）: 表の3着内の見込みの帯ごとの実際の3着内。
// 見込み10%未満は実際も同じ（6.2 vs 6.2）なので出さない。10〜20% → 16.6、20〜30% → 26.5（3年とも見込みより+1〜3pt）
function starActual(t3) { return t3 >= 0.1 && t3 < 0.2 ? 17 : (t3 >= 0.2 && t3 < 0.3 ? 27 : null); }

// 比較材料の欄 → 札の文字。文から短く作れるものは作る。tone: up / down / ''
function chipOf(sec, p) {
  var m;
  switch (sec) {
    case '3つの順位': return { t: '強さ・時計・上がり上位', tone: 'up' };
    case '人気の落とし穴': return { t: /休み明け/.test(p) ? '休み明けの人気馬' : (/牝馬/.test(p) ? '牝馬（夏以外）' : '人気の落とし穴'), tone: 'down' };
    case '見直し材料': return { t: '見直し', tone: 'up' };
    case '巻き返し候補': return { t: '巻き返し候補', tone: 'up' };
    case '前走のレベル': return /レベルの高い/.test(p) ? { t: '前走ハイレベル', tone: 'up' } : { t: '前走から勝ち馬なし', tone: '' };
    case '舞台の実績': m = p.match(/(\d+-\d+-\d+-\d+)/); return { t: '同舞台 ' + (m ? m[1] : '実績'), tone: '' };
    case '流れの向き': return { t: /速くなって/.test(p) ? '速い流れ向き' : (/遅く/.test(p) ? '遅い流れ向き' : '流れの向き'), tone: '' };
    case '回り': m = p.match(/(左|右)回りが初めて/); if (m) return { t: m[1] + '回り初', tone: '' };
                 m = p.match(/(左|右)回りで(\d+-\d+-\d+-\d+)/); return { t: m ? m[1] + '回り ' + m[2] : '回り', tone: '' };
    case '騎手と厩舎': return { t: /叩いてから/.test(p) ? '厩舎: 叩き良化型' : '騎手・厩舎', tone: '' };
    case '前走との差':
      if (/連闘/.test(p)) return { t: '連闘', tone: '' };
      m = p.match(/(\d+)mの距離(延長|短縮)/); if (m) return { t: (m[2] === '延長' ? '+' : '−') + m[1] + 'm', tone: '' };
      m = p.match(/(中\d+週)/); if (m) return { t: m[1], tone: '' };
      return { t: '前走との差', tone: '' };
    case '斤量': m = p.match(/(\d+)kg(増|減)/); return { t: m ? '斤量' + (m[2] === '増' ? '+' : '−') + m[1] : '斤量', tone: '' };
    case '休み明け': m = p.match(/約(\d+)か月/); return { t: m ? '休み明け' + m[1] + 'か月' : '休み明け', tone: '' };
    case '調教': return { t: /終いは甘い/.test(p) ? '調教 終い甘め' : '調教 全体上位', tone: /終いは甘い/.test(p) ? 'down' : '' };
    case '前走の形': m = p.match(/前走.*?は(.+?)で(\d+着)/); return { t: m ? '前走 ' + m[1].replace(/からの/, '→').slice(0, 12) + ' ' + m[2] : '前走の形', tone: '' };
    case '血統': return { t: /得意/.test(p) ? '血統: この条件得意' : (/苦手/.test(p) ? '血統: この条件苦手' : '血統'), tone: '' };
    case '持ち時計': return { t: /一番/.test(p) ? '持ち時計1位' : '持ち時計', tone: 'up' };
    case '鞍上': m = p.match(/とは(\d+-\d+-\d+-\d+)/); return { t: (/戻る/.test(p) ? '鞍上戻り' : '乗り替わり') + (m ? ' ' + m[1] : ''), tone: '' };
    case '兄弟': return { t: '兄弟に活躍馬', tone: '' };
    case '勝ち上がり': return { t: /逃げ切り/.test(p) ? '前走 逃げ切り勝ち' : '前走 勝ち上がり', tone: '' };
    case '展開の向き不向き': return { t: /助けがあった/.test(p) ? '前走 展開の助け' : (/向かん|不向き|逆/.test(p) ? '前走 展開不向き' : '前走の展開'), tone: /助けがあった/.test(p) ? 'down' : 'up' };
    case 'データの外の馬': return { t: '地方・海外の前走', tone: '' };
    case '経歴・陣営': return { t: /連覇/.test(p) ? '連覇がかかる' : '経歴', tone: '' };
    case '気になる点': return { t: '気になる点', tone: 'down' };
    case '時計の比較': return { t: '時計の比較', tone: 'up' };
    default: return { t: sec, tone: '' };
  }
}

// 比較材料を 馬ごと（馬名が1頭だけ出てくる文）と レース全体（それ以外）に分ける
function splitStory(d) {
  var per = {}, race = [];
  var st = (d.story && d.story.sections) || {};
  var names = (d.horses || []).map(function (h) { return h.name; }).filter(Boolean)
    .sort(function (a, b) { return b.length - a.length; });   // 長い名前から（部分一致の取り違えを防ぐ）
  Object.keys(st).forEach(function (sec) {
    if (sec === '総括') return;
    st[sec].forEach(function (p) {
      var hit = [], rest = p;
      names.forEach(function (n) { if (rest.indexOf(n) >= 0) { hit.push(n); rest = rest.split(n).join(''); } });
      if (sec !== '展開' && hit.length === 1) (per[hit[0]] = per[hit[0]] || []).push({ sec: sec, p: p });
      else race.push({ sec: sec, p: p });
    });
  });
  return { per: per, race: race };
}

// 調教の列（今の表と同じ 🌟/🌟🌟 と終いの順位。くわしい内訳は押した時の欄へ）
function ckCell(h) {
  var c = h.chokyo_rank;
  if (h.chokyo_note && !h.chokyo) return '<span class="jk">' + esc(h.chokyo_note) + '</span>';   // 美浦・栗東の記録に無い馬（海外の馬など）。記事から（special_sokatsu.py）
  if (!h.chokyo && !(c && c.f1_pct !== undefined && c.f1_pct <= 1)) return '';
  var both = c && c.pct <= 1 && c.f1_pct <= 1;
  var star = h.chokyo ? (both ? '🌟🌟' : '🌟') : '';
  var p = function (v) { return v < 1 ? v.toFixed(1) : Math.round(v); };
  var amai = c && c.pct <= 5 && c.f1_pct > 15;
  // 終いと全体の両方を出す（今の表と同じ「終い上位・全体上位」。列が細いので2行に）
  return star + (c && c.f1_pct !== undefined ? '<br><span class="jk">終い' + p(c.f1_pct) + '%<br>全体' + p(c.pct) + '%' + (amai ? '<br>（終い甘め）' : '') + '</span>'
                 : (c && c.pct !== undefined ? '<br><span class="jk">全体' + p(c.pct) + '%</span>' : ''));
}
function ckLine(h) {
  var c = h.chokyo_rank;
  if (!c || !(h.chokyo || c.f1_pct <= 1)) return '';
  return '<p><span class="dm-sec">調教</span>' + esc(c.loc + c.kind + ' ' + (c.days || 14) + '日間 ' + c.n.toLocaleString() + '本中 終い' +
         c.f1_rank.toLocaleString() + '位・全体' + c.rank.toLocaleString() + '位') + '</p>';
}

function horseTable(d) {
  var hs = (d.horses || []).slice().sort(function (a, b) { return (b.mc_win || 0) - (a.mc_win || 0); });
  var sp = splitStory(d);
  var hasRes = hs.some(function (h) { return h.rank_result; });
  var hasCk = hs.some(function (h) { return ckCell(h); });
  var ncol = 5 + (hasCk ? 1 : 0) + (hasRes ? 1 : 0);
  var html = '<div class="tablewrap"><table class="dm-tbl"><tr><th>印</th><th class="c uma">番</th><th>馬名</th>' + (hasCk ? '<th>調教</th>' : '') +
             '<th class="num">勝率</th><th class="num">3着内</th>' + (hasRes ? '<th class="c">着</th>' : '') + '</tr>';
  hs.forEach(function (h, i) {
    var ck = ckCell(h);
    var mats = (sp.per[h.name] || []).filter(function (m) { return !(m.sec === '調教' && ck && !/終いは甘い/.test(m.p)); });
    var labels = mats.map(function (m) { var c = chipOf(m.sec, m.p); return (c.tone === 'up' ? '↑' : c.tone === 'down' ? '↓' : '') + esc(c.t); });
    var sa = (h.chokyo && !h.mark) ? starActual(h.top3_est || 0) : null;
    var lines = mats.map(function (m) { return '<p><span class="dm-sec">' + esc(m.sec) + '</span>' + esc(m.p) + '</p>'; }).join('') + ckLine(h);
    var tap = lines ? ' dm-tap' : '';
    html += '<tr class="dm-row' + tap + '" data-i="' + i + '">' +
            '<td class="c">' + esc(h.mark || '') + '</td><td class="c uma">' + esc(h.umaban || '') + '</td>' +
            '<td class="wrapcell">' + esc(h.name) + ((h.style && h.style !== '—') ? '(' + esc(h.style) + ')' : '') + (h.jockey ? ' <span class="jk">' + esc(h.jockey) + '</span>' : '') + hintLine(h) +
            (labels.length || lines ? '<div class="dm-mat">' + labels.join('・') + (lines ? ' <span class="dm-more">▸</span>' : '') + '</div>' : '') + '</td>' +
            (hasCk ? '<td class="seihai c dm-ck">' + ck + '</td>' : '') +
            '<td class="num">' + pct(h.mc_win) + '</td>' +
            '<td class="num">' + pct(h.top3_est) + (sa ? '<br><span class="jk" title="印なしで🌟、見込みが同じくらいの馬の過去の3着内（2024〜26）">🌟実績' + sa + '%</span>' : '') + '</td>' +
            (hasRes ? '<td class="c' + (h.rank_result && h.rank_result <= 3 ? ' dm-in' : '') + '">' + esc(h.rank_result || '') + '</td>' : '') + '</tr>';
    if (lines) html += '<tr class="dm-detail" data-for="' + i + '" hidden><td colspan="' + ncol + '">' + lines + '</td></tr>';
  });
  html += '</table></div>';
  return { html: html, race: sp.race };
}

function paceBlock(d, race) {
  var f = d.formation || {}, html = '';
  var tenkai = race.filter(function (x) { return x.sec === '展開'; });
  var other = race.filter(function (x) { return x.sec !== '展開'; });
  if (f.first || tenkai.length) {
    html += '<div class="line"><b>展開</b></div>';
    if (tenkai.length) html += '<p class="note">' + esc(tenkai[0].p) + '</p>';
    if (f.first) html += '<pre class="formation-fig dm-fig">1角 ' + esc(f.first) + '\n4角 ' + esc(f.last) + '</pre>';
    if (tenkai.length > 1) html += '<details class="dm-fold"><summary>展開の続き</summary>' +
      tenkai.slice(1).map(function (x) { return '<p>' + esc(x.p) + '</p>'; }).join('') + '</details>';
  }
  if (other.length) {
    html += '<details class="dm-fold"><summary>2頭以上にかかわる材料 ' + other.length + '件</summary>' +
      other.map(function (x) { return '<p><span class="dm-sec">' + esc(x.sec) + '</span>' + esc(x.p) + '</p>'; }).join('') + '</details>';
  }
  return html;
}

function fullCard(d) {
  var t = horseTable(d);
  var html = '<div class="vb-inner dm">';
  html += renderResultLine(d);
  html += t.html;
  html += '<div class="dm-legend">馬を押すと材料の元の文。材料は読み物で、印・確率には入っていません（🛡️⚠️だけは集計で確かめた一言）。</div>';
  html += paceBlock(d, t.race);
  // 説明・注記はここに全部畳む
  html += '<details class="dm-fold"><summary>表の見方・注記・くわしい数字</summary>';
  html += '<p class="note">見方の説明は <a href="about.html#howto">使い方</a> にもあります。</p>';
  html += '<div class="line">' + plainReason(d) + '</div>';
  if ((d.bets || []).length) html += '<div class="bet">買い目（元の文）:</div><ul>' + d.bets.map(function (b) { return '<li>' + esc(withUmaban(soften(b), d)) + '</li>'; }).join('') + '</ul>';
  (d.bet_notes || []).forEach(function (n) { html += '<div class="note">' + esc(soften(n)) + '</div>'; });
  html += '<div class="note">' + plainGap(d.gap || {}) + '</div>' + modelNote(d);
  html += '<div class="note">◎は勝つ確率がいちばん高い馬（サインのレースはサインの軸）。○▲△と表の並びは勝つ確率の順。</div>';
  html += renderLearningProfile(d.learning_profile || {});
  html += renderFormation(d);
  html += renderDetail(d, (d.verdict || {}).reason);
  html += '</details></div>';
  return html;
}

// 行を押すと材料の元の文を開閉（CSP でインラインの onclick は使えないので委譲）
document.addEventListener('click', function (e) {
  var tr = e.target.closest && e.target.closest('tr.dm-tap');
  if (!tr) return;
  var det = tr.parentNode.querySelector('tr.dm-detail[data-for="' + tr.getAttribute('data-i') + '"]');
  if (det) { det.hidden = !det.hidden; tr.classList.toggle('dm-open', !det.hidden); }
});
var LATEST_LIST = [];
function fillMore(det) {
  if (!det || det._filled) return;
  var i = det.getAttribute('data-more');
  if (i === null || i === '' || !LATEST_LIST[Number(i)]) return;
  det._filled = true;
  var sum = det.querySelector('summary');
  det.innerHTML = '';
  det.appendChild(sum);
  det.insertAdjacentHTML('beforeend', fullCard(LATEST_LIST[Number(i)]));
}

/* ---------- トップ(最新予想) ---------- */
function initLatest() {
  var el = document.getElementById('latest');
  loadJSON(DATA + 'index.json').then(function (idx) {
    setUpdated(idx.generated_at);
    var latest = idx.latest_date;
    var todays = (idx.races || []).filter(function (r) {
      return (r.race_date || r.date) === latest;
    });
    if (!todays.length) { el.innerHTML = '<p>まだ予想がありません。</p>'; return; }
    // 当日の進行は1Rからなので、場ごとに R番号の昇順で並べる(番組表と同じ読み順)
    todays.sort(function (a, b) {
      var va = String(a.venue_name || a.venue || ''), vb = String(b.venue_name || b.venue || '');
      if (va !== vb) return va < vb ? -1 : 1;
      return (a.race_no || 99) - (b.race_no || 99);
    });
    document.getElementById('latest-date').textContent = '最新予想日: ' + latest + '(' + todays.length + 'レース)';
    // その日の全レースを1つにまとめた latest.json（publish_site.write_latest）を1回で読む。
    // 無い・古い時は従来どおりレースごとに読む
    var byFile = {};
    return loadJSON(DATA + 'latest.json').then(function (lt) {
      if (lt.latest_date !== latest) throw new Error('old');
      (lt.files || []).forEach(function (f, k) { byFile[f] = lt.races[k]; });
      return todays.map(function (r) { if (!byFile[r.file]) throw new Error('missing'); return byFile[r.file]; });
    }).catch(function () {
      return Promise.all(todays.map(function (r) { return loadJSON(DATA + 'archive/' + r.file); }));
    }).then(function (list) {
        LATEST_LIST = list;
        var rows = list.map(function (d, i) { return { d: d, idx: i }; });
        // 上部にその日の要約(買い目のあるレース/見送り)、続けて従来どおりカードを縦に並べる
        el.innerHTML = renderDaySummary(rows) +
                       list.map(function (d, i) { return hasSokatsu(d) ? renderCompactCard(d, i) : renderVerdictCard(d, i); }).join('');
          if (window.initRacePicker) window.initRacePicker(el, list);
      });
  }).catch(function (e) { el.innerHTML = '<p>読み込みエラー: ' + esc(e.message) + '</p>'; });
}

/* ---------- 成績ページ ---------- */
/* 2ブロック構成(指示書§7): 上=前向き実績(このサイトに載せた予想の結果)、
   下=過去データ(遡及バックテスト)。価値が高い順に並べ、合算はしない。
   前向きは当面 N が一桁なので、N基準の色分けが誤読を防ぐ命綱。 */
var RETRO_NOTE = '<p class="frozen-note">※ この表は<b>過去データ（遡及）での成績</b>です。' +
                 'このサイトに載せた予想の結果は、上の「前向き実績」に入っています。両者は合算しません。</p>';

function nColor(color) {
  if (color === 'gray_参考外') return 'n-gray';
  if (color === 'light_傾向') return 'n-light';
  return 'n-normal';
}
/* 数値も stats.json 由来＝外部データなので素通ししない。
   esc() は数値の見た目を1文字も変えない(String(91.7)→"91.7")ので表示は不変。 */
function cell(c, extraClass) {
  var ex = extraClass ? ' ' + extraClass : '';
  if (!c || c.n === 0) return '<td class="num n-gray' + ex + '">—</td>';
  var roi = (c.roi === null ? '—' : esc(c.roi) + '%');
  var f5 = (c.f5_roi === null || c.f5_roi === undefined ? '' : ' <span class="note">まぐれ除き ' + esc(c.f5_roi) + '%</span>');
  var hit = (c.hit_rate === null ? '—' : esc(c.hit_rate) + '%');
  return '<td class="num ' + nColor(c.color) + ex + '">' + hit + ' / ' + roi + f5 +
         '<br><span class="note">N=' + esc(c.n) + '</span></td>';
}
function renderSeriesTable(series, unitLabel) {
  if (!series || series.available === false) {
    return '<p class="note">' + esc((series && series.reason) || 'データ無し') + '</p>';
  }
  var byYear = series.by_year || {};
  var years = Object.keys(byYear).sort();
  var months = [];
  for (var m = 1; m <= 12; m++) months.push(m);
  // 月別12列はスマホで実測2,630px(可視363px)＝7.2倍の横スクロールになり実質読めない。
  //   ・月別セルに col-month を振り、スマホでは列ごと隠す(年計だけ残す)
  //   ・隠した月別は下の折りたたみ(スマホのみ表示)で縦に読める形で出す
  //   ・夏合算(6-8月)は §6既知の弱点のモニタとして判断に使う枠なので、
  //     月別ではなく**年計と同じ層**に残す(スマホでも常に見える)
  var html = '<div class="tablewrap"><table>';
  html += '<caption>' + esc(soften(series.series)) + '（当たった率 / 回収率・件数つき）</caption>';
  html += '<tr><th>年</th><th class="num">年計</th>';
  months.forEach(function (m) { html += '<th class="num col-month">' + m + '月</th>'; });
  html += '</tr>';
  years.forEach(function (y) {
    var yr = byYear[y];
    html += '<tr class="year-total"><th>' + esc(y) + '</th>' + cell(yr.year_total);
    months.forEach(function (m) { html += cell((yr.months || {})[m], 'col-month'); });
    html += '</tr>';
  });
  // 夏合算(6-8月)行 — 年計と同じ層(スマホでも隠さない)
  var summer = series.summer_6_8 || {};
  var summerText = '';
  if (Object.keys(summer).length) {
    summerText = Object.keys(summer).sort().map(function (y) {
      var s = summer[y];
      return esc(y) + ': ' + (s.hit_rate === null ? '—' : esc(s.hit_rate) + '%') +
             ' / ' + (s.roi === null ? '—' : esc(s.roi) + '%') + '(N=' + esc(s.n) + ')';
    }).join('　');
    // num は white-space:nowrap なので使わない(1行に伸びて表が横に広がる)。折り返させる。
    html += '<tr><th>夏(6-8月)</th><td class="wrapcell" colspan="13">' + summerText + '</td></tr>';
  }
  html += '</table></div>';

  // スマホ用: 隠した月別を折りたたみで縦に読ませる(デスクトップではCSSで非表示)
  if (years.length) {
    html += '<details class="mobile-only"><summary>月ごとの内訳を見る</summary>';
    years.forEach(function (y) {
      var yr = byYear[y];
      var ms = yr.months || {};
      var keys = months.filter(function (m) { return ms[m] && ms[m].n; });
      if (!keys.length) return;
      html += '<div class="tablewrap"><table>';
      html += '<caption>' + esc(y) + '年</caption>';
      html += '<tr><th>月</th><th class="num">当たった率 / 回収率</th></tr>';
      keys.forEach(function (m) {
        html += '<tr><th>' + m + '月</th>' + cell(ms[m]) + '</tr>';
      });
      html += '</table></div>';
    });
    html += CLOSE_LINK + '</details>';
  }

  if (series.summer_weak_flag) {
    html += '<p class="frozen-note">⚠️ 夏(6-8月)の成績が沈んでいます → 特別サインを1ランク低く見るかを検討中（引き続き確認）。</p>';
  }
  return html;
}
/* 前向き実績(運用) — stats_forward.json。N と F5 を必ず併記し、N基準色を適用する。 */
function fwdCell(c) {
  if (!c || !c.n) return '<td class="num n-gray">—<br><span class="note">N=0</span></td>';
  var roi = (c.roi === null ? '—' : esc(c.roi) + '%');
  var f5 = (c.f5_roi === null || c.f5_roi === undefined ? '—' : esc(c.f5_roi) + '%');
  return '<td class="num ' + nColor(c.color) + '">' + (c.hit_rate === null ? '—' : esc(c.hit_rate) + '%') +
         ' / ' + roi + '<br><span class="note">まぐれ除き ' + f5 + '・N=' + esc(c.n) + '</span></td>';
}
function renderForward(fw) {
  if (!fw) {
    return '<p class="note">前向き実績はまだありません（結果の突合が未実行）。</p>';
  }
  var s = fw.series || {};
  var keys = ['conf_fukusho', 'seihai_fukusho', 'group_fukusho', 'wide3', 'step_umaren', 'seihai_umaren', 'gap_fukusho'];
  // 研究終了の系列(retired)はグレーで出す。試験運用(trial)は件数が少ないうちは参考。
  var rowCls = function (v) { return v && v.retired ? ' class="retired"' : ''; };
  var html = '';
  html += '<p class="note">' + esc(fw.period_from) + ' 以降に<b>このサイトに載せた予想</b>だけを、' +
          '公開した買い目のまま採点しています（あとから買い目を変えることはしません）。' +
          '結果が確定した分のみ集計。<b>結果待ち ' + esc(fw.pending) + ' 件</b>。</p>';
  html += '<div class="tablewrap"><table>';
  html += '<caption>前向き実績（当たった率 / 回収率・件数つき）</caption>';
  // th は既定で nowrap のため、買い方の長いラベル(「特別サイン◎複勝(100円/1点)」等)が
  // 1行に伸びて表が横に広がっていた(実測242px)。この列だけ折り返させる。
  html += '<tr><th class="wraphead">買い方</th><th class="num">全件</th>' +
          '<th class="num">8倍以上を除いた分</th></tr>';
  keys.forEach(function (k) {
    var v = s[k];
    if (!v) return;
    html += '<tr' + rowCls(v) + '><th class="wraphead">' + esc(soften(v.label)) + '</th>' +
            fwdCell(v.all) + fwdCell(v.rule_8_15) + '</tr>';
  });
  html += '</table></div>';
  html += '<p class="note">🧪上位一致サインは 2026-09-28 から試験運用で出している買い目です（過去のデータで2つの期間とも確かめた条件。' +
          '小さめのサイズで、件数がたまってから続けるかを判断します）。🧪段差サイン（馬連1点）は公開後の 22件で 当たり2件・回収62% と過去を大きく下回ったため、2026-12-13 から買い目に出していません（グレーは過去の記録です）。' +
          '📐実力差サイン（格差シグナル）は成績が振るわず研究を終えたため、2026-09-28 から買い目に出していません（グレーは過去の記録です）。</p>';
  // 各買い方を推奨している理由（過去データでの 当たった率 / 回収率）。回収率だけを書かず、必ず当たった率を並べる（2026-10-03）
  html += '<div class="tablewrap"><table>';
  html += '<caption>それぞれの買い方を出している理由（過去データでの 当たった率 / 回収率）</caption>';
  html += '<tr><th class="wraphead">買い方</th><th class="wraphead">過去データでの成績</th></tr>';
  [
    ['🌈特別サイン◎複勝', '2024年〜2026年6月の 306件で 当たり約49%・回収約92%（まぐれ除き約83%）。2026-10-02 から時計の条件を新しくした形では 152件で 当たり約60%・回収約94%。'],
    ['🌈特別サインの馬連3点', '234件で 当たり約20%・回収約80%（まぐれ除き約69%）。'],
    ['🧪上位一致サイン◎複勝', '2022〜23年 63件で 当たり68%・回収101%、2024〜26年 109件で 当たり66%・回収99%。'],
    ['🧪段差サイン 馬連1点（終了）', '2022〜23年 342件で 当たり約14%・回収104%、2024〜26年 419件で 当たり約14%・回収112%（◎の単勝が3倍以上のレース）。このサイトでは 22件で 当たり2件・回収62% と振るわず、2026-12-13 で終了。'],
    ['📐実力差サイン（終了）', 'このサイトに載せた 12件で 当たり50%・回収56% と振るわず、2026-09-28 で終了。']
  ].forEach(function (r) {
    html += '<tr><th class="wraphead">' + esc(r[0]) + '</th><td class="wraphead">' + esc(r[1]) + '</td></tr>';
  });
  html += '</table></div>';
  html += '<p class="note">回収率はどれも100%前後かそれ未満です。<b>儲かる買い方としてではなく、当たりやすさ（当たった率）を重視して選んでいます</b>。' +
          '過去データの成績は、これからも同じになる保証ではありません。</p>';

  // 参考外(N<10)の判定は**系列ごと**に行う(2026-08-03修正)。
  //   以前は全系列のNを合算して判定していたため、たとえば N=7 と N=5 で
  //   合計12となり警告が消える一方、セルの色は各系列N<10で「参考外」のグレーのまま、
  //   という不整合が起きていた。系列は別の買い方なので合算に意味がない
  //   (片方30件・片方2件でも警告が消えてしまう)。
  //   Nを系列ごとに数えるのは stats.json のN基準色と同じ原則。
  // 入力不完全な予想を含めたまま計上している旨を必ず出す(除外しない方針)
  html += '<p class="frozen-note">※ 2026-08-09・08-15 の一部レースは、出走メンバーの' +
          '取り込みミスにより1頭欠けた状態で計算された予想が含まれます。' +
          '<b>除外せずそのまま計上しています</b>。</p>';

  var thin = keys.map(function (k) { return s[k]; })
                 .filter(function (v) { return v && v.all && v.all.n > 0 && v.all.n < 10; });
  if (thin.length) {
    html += '<p class="frozen-note">⚠️ 件数が10件未満の買い方があります（' +
            thin.map(function (v) { return esc(soften(v.label)) + ' N=' + esc(v.all.n); }).join(' / ') +
            '）。この数字で良し悪しを判断できる段階ではありません。' +
            '表のグレーは「参考外」を表しています。</p>';
  }
  // 計算の版ごとの内訳(2026-09-26 追加)。V9.3〜V9.5 で計算が変わったので、前後を分けて見られるようにする。
  if ((fw.by_era || []).length) {
    html += '<div class="tablewrap"><table>';
    html += '<caption>計算の版ごとの内訳（当たった率 / 回収率・件数つき）</caption>';
    html += '<tr><th class="wraphead">買い方</th>' +
            fw.by_era.map(function (e) { return '<th class="num">' + esc(e.label) + '</th>'; }).join('') + '</tr>';
    keys.forEach(function (k) {
      if (!s[k]) return;
      html += '<tr' + rowCls(s[k]) + '><th class="wraphead">' + esc(soften(s[k].label)) + '</th>' +
              fw.by_era.map(function (e) { return fwdCell(((e.series || {})[k] || {}).all); }).join('') + '</tr>';
    });
    html += '<tr><th class="wraphead">見送ったレースの本命が3着以内（参考）</th>' +
            fw.by_era.map(function (e) {
              var k = e.skipped || {};
              return '<td class="num">' + (k.n ? esc(k.axis_top3) + ' / ' + esc(k.n) + ' 件' : '—') + '</td>';
            }).join('') + '</tr>';
    html += '</table></div>';
    html += '<p class="note">2026-09-26 の予想から計算の材料を増やしました（くわしくは「このサイトについて」）。' +
            '見送ったレースの本命は、2026-09-27 以降に確定した予想から「勝つ確率がいちばん高い馬」です。' +
            '新しい計算の件数が少ないうちは判断材料にしません。</p>';
  }
  var sr = fw.skipped_reference || {};
  if (sr.n) {
    // 見送りは理由で分けて出す。「危険サインを避けた」と「条件が出なかった」は
    // 追跡したいことが違うので混ぜない。
    var line = function (o, lab) {
      if (!o || !o.n) return '';
      return '<li>' + lab + ' ' + esc(o.n) + ' 件 — 本命が3着以内だったのは ' +
             esc(o.axis_top3) + ' 件（うち1着 ' + esc(o.axis_win) + ' 件）</li>';
    };
    html += '<p class="note">見送ったレース ' + esc(sr.n) + ' 件の事後確認（参考）:</p>';
    // 内訳(gap_disagree/no_signal)は新しい stats_forward.json にしか無い。
    // 古い版を配信している間は内訳が空になり見出しだけ残るので、合算値に落とす。
    var breakdown = line(sr.gap_disagree, '上位馬がバラバラで見送り') +
                    line(sr.no_signal, '買う条件が不足で見送り');
    html += '<ul class="note">' +
            (breakdown || line(sr, '見送り（理由の内訳なし）')) + '</ul>';
    html += '<p class="note"><b>これは買っていないので、上の回収率には入れていません。</b></p>';
  }
  return html;
}

function renderVenueMap() {
  var html = '<div class="tablewrap"><table>';
  html += '<caption>競馬場ごとの傾向（2026-07-16 時点）</caption>';
  html += '<tr><th>競馬場</th><th>評価</th><th>傾向・注意</th></tr>';
  var order = ['京', '東', '福', '阪', '小', '中'];
  order.forEach(function (v) {
    var g = VENUE_MAP[v];
    html += '<tr><td>' + v + '</td><td class="c">' + esc(g[0]) + '</td><td>' + esc(g[1]) + '</td></tr>';
  });
  html += '<tr><td>他ローカル</td><td class="c">—</td><td>物差し無し(控えめ)</td></tr>';
  html += '</table></div>';
  return html;
}
function initStats() {
  var el = document.getElementById('stats');
  // 前向き(stats_forward.json)は未生成のこともあるので、無ければ null で続行する。
  Promise.all([
    loadJSON(DATA + 'stats.json'),
    loadJSON(DATA + 'stats_forward.json').catch(function () { return null; })
  ]).then(function (arr) {
    var st = arr[0], fw = arr[1];
    setUpdated(st.generated_at);
    var fk = st.seihai_fukusho || {};
    var um = st.hyojun_umaren || {};
    var html = '';
    // ── 上: 前向き実績(このサイトに載せた予想の結果) ──
    html += '<h2>前向き実績（このサイトに載せた予想の結果）</h2>';
    html += renderForward(fw);
    // ── 下: 過去データ(遡及バックテスト) ──
    html += '<h2>過去データでの成績（遡及）</h2>';
    html += RETRO_NOTE;
    html += '<h3>「特別サイン」の成績</h3>';
    html += '<p class="note">配当が分かった ' + esc(fk.coverage_matched) + ' 件で集計（サイン点灯は全 ' + esc(fk.fired_total) + ' 件）。</p>';
    html += renderSeriesTable(fk, '100円');
    html += '<h3>馬連3点（軸＋2〜4番人気の予想馬）</h3>';
    html += renderSeriesTable(um, '300円');
    html += '<h2>競馬場ごとの傾向</h2>';
    html += renderVenueMap();
    html += '<h2>大事な注意（必ず読んでください）</h2><div class="frozen-note"><ul>';
    (st.frozen_notes || []).forEach(function (n) { html += '<li>' + esc(soften(n)) + '</li>'; });
    html += '</ul>';
    html += '<details><summary>正式な注記（原文）</summary><ul>';
    (st.frozen_notes || []).forEach(function (n) { html += '<li>' + esc(n) + '</li>'; });
    ((fw && fw.notes) || []).forEach(function (n) { html += '<li>【前向き】' + esc(n) + '</li>'; });
    if (st.coverage_note) html += '<li>' + esc(st.coverage_note) + '</li>';
    html += '</ul></details></div>';
    el.innerHTML = html;
  }).catch(function (e) { el.innerHTML = '<p>読み込みエラー: ' + esc(e.message) + '</p>'; });
}

/* ---------- アーカイブ ---------- */
/* 一覧の「結果」列。買い目なし(hit=null)は着順だけ出し、的中/ハズレとは書かない。 */
function archiveResult(r) {
  if (r.result_status !== '確定') return '結果待ち';
  var rk = (r.result_axis_rank === null || r.result_axis_rank === undefined) ? null : r.result_axis_rank;
  var head = '◎' + (rk === null ? '—' : rk + '着');
  if (r.result_bet_hit === true) return head + ' 的中 ' + Math.round(r.result_payout) + '円';
  if (r.result_bet_hit === false) return head + ' ハズレ';
  return head + '（参考）';
}
function initArchive() {
  var el = document.getElementById('archive');
  loadJSON(DATA + 'index.json').then(function (idx) {
    setUpdated(idx.generated_at);
    var html = '<div class="tablewrap"><table>';
    // スマホでは「コース・クラス」と「強さ×時計」を隠す(実測+146px→0)。
    //   ・一覧の役割は 日付・場・R・判定・結果 で果たせる(コースは詳細を開けば分かる)
    //   ・「強さ×時計」は判定セルの補足(バラバラ/条件不足)と内容が重複するため
    html += '<tr><th>レース日</th><th>競馬場</th><th class="c">R</th><th class="col-drop">コース・クラス</th>' +
            '<th>判定</th><th>サイン</th><th class="col-drop">強さ×時計</th><th>結果</th><th></th></tr>';
    (idx.races || []).forEach(function (r, i) {
      // 一覧の判定も「行動」基準に揃える(index.json に bet_tier / gap_state がある)
      var av = actionVerdict(r.verdict, r.bet_tier, r.gap_state);
      // 見送り行は文字を落として、買い目のあった行を相対的に浮き上がらせる。
      // (最新予想の .vb-skip と同じ手法。列は増やさないのでスマホ幅に影響しない)
      html += '<tr' + (av.kind === 'bet' ? '' : ' class="row-skip"') + '>';
      html += '<td>' + esc(r.race_date || r.date) +
              (r.incomplete_entry ? '<br><span class="note incomplete-tag">※出走メンバー欠落</span>' : '') +
              '</td>';
      html += '<td>' + esc(r.venue_name || CODE_TO_NAME[(r.venue || '').charAt(0)] || r.venue) + '</td>';
      html += '<td class="c">' + (r.race_no ? esc(r.race_no) + 'R' : '—') + '</td>';
      html += '<td class="col-drop">' + esc(r.surface) + dist(r.distance) + ' ' + esc(r.race_class) + '</td>';
      html += '<td class="verdict-cell ' + av.cls + '">' + esc(av.label) +
              (av.kind === 'disagree' ? '<br><span class="note">バラバラ</span>'
             : av.kind === 'nosignal' ? '<br><span class="note">条件不足</span>' : '') + '</td>';
      html += '<td class="c">' + (r.seihai_fired ? '🌈' : '') + '</td>';
      html += '<td class="col-drop">' + esc(plainState(r.gap_state)) + '</td>';
      html += '<td class="c">' + esc(archiveResult(r)) + '</td>';
      html += '<td><a href="#" data-file="' + esc(r.file) + '" class="detail-link">詳細</a></td>';
      html += '</tr>';
      html += '<tr id="row-' + i + '"><td colspan="9" class="detail-slot"></td></tr>';
    });
    html += '</table></div>';
    el.innerHTML = html;
    // 詳細リンク: クリックで data.json を取得しインライン展開
    var links = el.querySelectorAll('.detail-link');
    Array.prototype.forEach.call(links, function (a, i) {
      a.addEventListener('click', function (ev) {
        ev.preventDefault();
        var slot = document.getElementById('row-' + i).querySelector('.detail-slot');
        if (slot.innerHTML) { slot.innerHTML = ''; return; }
        // index.json 由来のファイル名をURLに連結するので、形を検査してから使う
        // (../ 等が入っても data/archive/ の外へは出さない)。
        var file = String(a.getAttribute('data-file') || '');
        if (!/^[^/\\?#]+\.json$/.test(file)) {
          slot.innerHTML = '<span class="note">読み込み失敗: ファイル名が不正です</span>';
          return;
        }
        loadJSON(DATA + 'archive/' + file)   // 形は上で検査済み(/ \ ? # を含まない.json)
          // 2026-12-07 以降のレースは最新予想と同じ形（総括＋もっと見るの表）。それより前は公開した時の形のまま
          .then(function (d) { slot.innerHTML = (file.slice(0, 8) >= '20261207' && hasSokatsu(d)) ? renderCompactCard(d) : renderVerdictCard(d); })
          .catch(function (e) { slot.innerHTML = '<span class="note">読み込み失敗: ' + esc(e.message) + '</span>'; });
      });
    });
  }).catch(function (e) { el.innerHTML = '<p>読み込みエラー: ' + esc(e.message) + '</p>'; });
}

/* ---------- 共通: 最終更新表示 ---------- */
function setUpdated(ts) {
  var el = document.getElementById('updated');
  if (el && ts) el.textContent = '最終更新: ' + String(ts).replace('T', ' ');
}

/* ---------- 折りたたみの操作性(2026-08-02) ----------
   CSP(script-src 'self')でインラインhandlerが使えないため、document に委譲リスナを1つ置く。
   ・「▲ 閉じる」: 読み終わった位置で閉じ、その折りたたみの見出しへ戻す
   ・アコーディオン: **スマホ幅のみ**、別のレースを開いたら開いていたレースを閉じる
     (実測で1レース展開＝約2,773px＝3.4画面。何枚も開くと現在地を見失うため)
     デスクトップは複数レースを見比べられる方が有利なので従来どおり据え置き。 */
var MOBILE_Q = '(max-width: 640px)';

function isMobile() {
  return window.matchMedia && window.matchMedia(MOBILE_Q).matches;
}

function bindDetailsUX() {
  if (document._detailsUXBound) return;      // 再描画で二重登録しない
  document._detailsUXBound = true;

  // 「▲ 閉じる」
  document.addEventListener('click', function (ev) {
    var a = ev.target;
    if (!a || !a.classList || !a.classList.contains('close-details')) return;
    ev.preventDefault();
    var det = a.closest ? a.closest('details') : null;
    if (!det) return;
    det.open = false;
    var sum = det.querySelector('summary');
    if (sum && sum.scrollIntoView) sum.scrollIntoView({ block: 'nearest' });
  });

  // 「もっと見る」は開いた時に中身を作る（fillMore）
  document.addEventListener('toggle', function (ev) {
    var det = ev.target;
    if (det && det.tagName === 'DETAILS' && det.open && det.hasAttribute('data-more')) fillMore(det);
  }, true);

  // アコーディオン(スマホのみ・レース単位の一番外側の details だけが対象)
  document.addEventListener('toggle', function (ev) {
    var det = ev.target;
    if (!det || det.tagName !== 'DETAILS' || !det.open) return;
    if (!isMobile()) return;
    var card = det.closest ? det.closest('.verdict-block') : null;
    if (!card || det.parentElement !== card) return;   // 入れ子(ブロック3)は対象外
    Array.prototype.forEach.call(document.querySelectorAll('.verdict-block > details[open]'),
      function (other) { if (other !== det) other.open = false; });
  }, true);   // toggle はバブリングしないのでキャプチャで拾う
}

/* ---------- ページ初期化(2026-07-28) ----------
   以前は各HTMLに <script>initLatest();</script> のようなインラインスクリプトを
   直書きしていたが、CSP の script-src 'self' はインラインスクリプトを禁止するため
   撤去した。代わりに「どのコンテナidがあるか」でページを判定してここから呼ぶ。
   ページを増やすときは、専用コンテナのidをここに足す。 */
function autoInit() {
  bindDetailsUX();
  // 電波が切れた時の控え（sw.js）。https か手元の確認の時だけ
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }
  var off = function () {
    var u = document.getElementById('updated');
    if (!u) return;
    var b = document.getElementById('offline-note');
    if (!navigator.onLine && !b) {
      u.insertAdjacentHTML('afterend', '<div class="offline-note" id="offline-note">電波がありません。前に開いた時の内容を出しています。</div>');
    } else if (navigator.onLine && b) { b.parentNode.removeChild(b); }
  };
  window.addEventListener('online', off); window.addEventListener('offline', off); off();
  if (document.getElementById('latest')) { initLatest(); return; }   // index.html
  if (document.getElementById('stats')) { initStats(); return; }     // seiseki.html
  if (document.getElementById('archive')) { initArchive(); return; } // archive.html
  // 一覧を持たないページ(about / kensho)は最終更新だけ入れる
  if (document.getElementById('updated')) {
    loadJSON(DATA + 'index.json')
      .then(function (x) { setUpdated(x.generated_at); })
      .catch(function () {});
  }
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', autoInit);
} else {
  autoInit();   // app.js は </body> 直前で読むので通常はこちら
}
