// Ledus Veči · Barrel pasūtījumi
// Every order sent from the website's "Barrel nūjas" page is written into two tabs:
//   "Order"           - the sticks, laid out like Barrel's TEAM STICK ORDER form (one row per stick line), ready to send to Barrel
//   "Gripi un zeķes"  - RocketGrip grips and socks, one row per grip line and one row for socks
// Both tabs are created on the first order if they are missing. The old tab "Nūju pasūtījumi" is left as it is.
const SHEET_ID = '1Sngi6vW8dbZ3cnP73evBRWh4-yDhrY8Rzfdq3yfD8S8';
const ORDER_TAB = 'Order';
const EXTRA_TAB = 'Gripi un zeķes';

const FIRST = 4;      // first stick row on the Order tab
const ROWS = 30;      // stick rows the form starts with; more are inserted when they fill up
const COLS = ['No.', 'Player', 'Number', 'Hand', 'Blade pattern', 'Kick point', 'Flex', 'Shaft shape', 'Length (cm)',
  'Quantity (pcs)', 'Grip', 'Base colour', 'Colour', 'Logo', 'Notes'];
const EXTRA_HEAD = ['Laiks', 'Spēlētājs', 'Numurs', 'Prece', 'Skaits', 'Bez maksas', 'RocketGrip materiāls', 'RocketGrip dizains',
  'Krāsa', 'Teksts uz gripa', 'LDV logo', 'Zeķu izmērs'];

function doPost(e) {
  const o = JSON.parse(e.postData.contents);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);   // two players sending at the same moment must not write into the same rows
  try {
    const ss = SpreadsheetApp.openById(SHEET_ID);
    const when = Utilities.formatDate(new Date(o.laiks || Date.now()), 'Europe/Riga', 'yyyy-MM-dd HH:mm');

    // sticks -> Order tab, in Barrel's columns
    const sticks = (o.nujas || []).map(n => ['', n.uzNujas || '', n.numursUzNujas || '', n.puse || '', n.ieliekums || '',
      n.kickpoint || '', Number(n.flex) || n.flex || '', n.kats || '', Number(n.garums) || '', Number(n.skaits) || 1,
      n.katavirsma || '', n.pamatne || '', n.krasa || '', n.logo || '',
      [o.speletajs, n.ieliekumsCits, n.piezimes].filter(Boolean).join(' · ')]);
    if (sticks.length) writeSticks_(orderSheet_(ss), sticks);

    // grips and socks -> Gripi un zeķes tab
    const extra = (o.gripi || []).map(g => [when, o.speletajs, o.numurs, 'RocketGrip', g.skaits, g.bezMaksas, g.materials,
      g.dizains, g.krasa, g.teksts, g.logo, '']);
    if (o.zekes && o.zekes.skaits > 0) extra.push([when, o.speletajs, o.numurs, 'Zeķes', o.zekes.skaits, '', '', '', '', '', '', o.zekes.izmers]);
    if (extra.length) {
      const sh = extraSheet_(ss);
      sh.getRange(sh.getLastRow() + 1, 1, extra.length, EXTRA_HEAD.length).setValues(extra);
    }
    return ContentService.createTextOutput(JSON.stringify({ ok: true, sticks: sticks.length, extra: extra.length }))
      .setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}

// the stick rows run from row FIRST down to the row above the empty row before "SUMMARY"
function writeSticks_(sh, rows) {
  const lastStickRow = () => {
    const a = sh.getRange(FIRST, 1, sh.getLastRow() - FIRST + 1, 1).getValues();
    const i = a.findIndex(r => String(r[0]).trim() === 'SUMMARY');
    return FIRST + i - 2;
  };
  let last = lastStickRow();
  const emptyRows = () => sh.getRange(FIRST, 2, last - FIRST + 1, 1).getValues()
    .map((v, i) => String(v[0]).trim() === '' ? FIRST + i : 0).filter(Boolean);
  let empty = emptyRows();
  if (empty.length < rows.length) {
    // insert above the last stick row, so every summary formula (J4:J..) grows with the table
    const add = rows.length - empty.length + 5;
    sh.insertRowsBefore(last, add);
    last += add;
    sh.getRange(FIRST, 2, last - FIRST + 1, COLS.length - 1).setBackground('#FFF7CC');
    sh.getRange(FIRST, 1, last - FIRST + 1, 1).setFormulas(Array.from({ length: last - FIRST + 1 }, () => ['=ROW()-3']));
    empty = emptyRows();
  }
  rows.forEach((r, i) => sh.getRange(empty[i], 2, 1, COLS.length - 1).setValues([r.slice(1)]));
}

function extraSheet_(ss) {
  let sh = ss.getSheetByName(EXTRA_TAB);
  if (!sh) {
    sh = ss.insertSheet(EXTRA_TAB);
    sh.getRange(1, 1, 1, EXTRA_HEAD.length).setValues([EXTRA_HEAD]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

// builds the Order tab like Barrel's TEAM STICK ORDER form, with the summary under it
function orderSheet_(ss) {
  let sh = ss.getSheetByName(ORDER_TAB);
  if (sh) return sh;
  sh = ss.insertSheet(ORDER_TAB);
  const end = FIRST + ROWS - 1;                       // 33
  const rng = c => `$${c}$${FIRST}:$${c}$${end}`;
  const cnt = (col, v) => `=SUMIF(${rng(col)},${typeof v === 'number' ? v : `"${v}"`},${rng('J')})`;
  sh.getRange('A1').setValue('TEAM STICK ORDER').setFontSize(14).setFontWeight('bold');
  sh.getRange('A2').setValue('Fill in the yellow cells only. One row per player. If you need sticks in DIFFERENT lengths, use a separate row for each length.');
  sh.getRange(3, 1, 1, COLS.length).setValues([COLS]).setFontWeight('bold').setBackground('#1F2937').setFontColor('#FFFFFF');
  sh.getRange(FIRST, 1, ROWS, 1).setFormulas(Array.from({ length: ROWS }, () => ['=ROW()-3']));
  sh.getRange(FIRST, 2, ROWS, COLS.length - 1).setBackground('#FFF7CC');
  sh.setFrozenRows(3);

  // summary, the same formulas as Barrel's form
  let r = end + 2;                                    // 35
  sh.getRange(r, 1).setValue('SUMMARY').setFontWeight('bold');
  sh.getRange(r + 1, 2, 4, 2).setValues([
    ['Total sticks (pcs):', `=SUM(${rng('J')})`],
    ['Players:', `=COUNTA(${rng('B')})`],
    ['Left-hand (pcs):', cnt('D', 'Left')],
    ['Right-hand (pcs):', cnt('D', 'Right')]]);
  r += 8;                                             // 43
  sh.getRange(r, 1).setValue('STICK COUNT (PCS) BY CATEGORY').setFontWeight('bold');
  const block = (row, col, title, values, letter) => {
    const out = [[title, 'Pcs']].concat(values.map(v => [v, cnt(letter, v)]));
    out.push(['Total', `=SUM(${sh.getRange(row + 1, col + 1).getA1Notation()}:${sh.getRange(row + values.length, col + 1).getA1Notation()})`]);
    sh.getRange(row, col, out.length, 2).setValues(out);
    sh.getRange(row, col, 1, 2).setFontWeight('bold');
    return row + out.length + 1;
  };
  let left = r + 2;                                   // column B
  left = block(left, 2, 'Hand', ['Left', 'Right'], 'D');
  left = block(left, 2, 'Blade pattern', ['P28', 'P28M', 'P88', 'P88M', 'P90', 'P90M', 'P92', 'P92M', 'PM9', 'P02', 'Other'], 'E');
  left = block(left, 2, 'Kick point', ['Low', 'Mid', 'High'], 'F');
  left = block(left, 2, 'Colour', ['RED', 'ORANGE', 'YELLOW', 'GOLD', 'GREEN', 'LIGHT BLUE', 'MIAMI BLUE', 'NAVY BLUE', 'PURPLE', 'BLACK', 'WHITE', 'CUSTOM'], 'M');
  let mid = r + 2;                                    // column E
  mid = block(mid, 5, 'Flex', Array.from({ length: 12 }, (_, i) => 55 + i * 5), 'G');
  mid = block(mid, 5, 'Shaft shape', ['Square', 'Round'], 'H');
  mid = block(mid, 5, 'Grip', ['Standard', 'Tactile', 'Corner Tac'], 'K');
  mid = block(mid, 5, 'Base colour', ['WHITE', 'BLACK'], 'L');
  mid = block(mid, 5, 'Logo', ['YES', 'NO'], 'N');
  block(r + 2, 8, 'Length (cm)', Array.from({ length: 26 }, (_, i) => 160 + i), 'I');
  sh.getRange(left, 2).setValue('Logo artwork is supplied once per order, with the mockup.');
  sh.autoResizeColumns(1, COLS.length);
  return sh;
}
