// Starting price lists, transcribed from the 2026 price sheets:
//   2026_Retail_Pricing.pdf, 2026_Contract_Wholesale_Pricing.pdf, 2026__Wholesale_Pricing_BYU.pdf
// These load the first time the app runs. After that, the owner edits prices on
// the Pricing page and this file is only used by "Reset to price sheet".
//
// Tables below are written the way the sheets print them: one row per column
// option (colors, stitch count, size), one number per quantity break.

// Turn "one row per option" into prices[qtyBreak][option].
function grid(rowsByOption) {
  const cols = rowsByOption[0].length;
  return Array.from({ length: cols }, (_, b) => rowsByOption.map(r => r[b]));
}

// Embroidery: sheet lists up to 13,000 stitches plus an "Additional 1000" row.
// We extend to 20,000 stitches by adding that row for each extra thousand.
function embroidery(rows, extraPer1000, digitizeSmall, digitizeLarge, adders) {
  const levels = ['0-3,000', '3,001-4,000', '4,001-5,000', '5,001-6,000', '6,001-7,000', '7,001-8,000',
    '8,001-9,000', '9,001-10,000', '10,001-11,000', '11,001-12,000', '12,001-13,000'];
  const all = rows.map(r => r.slice());
  let last = all[all.length - 1];
  for (let k = 13; k < 20; k++) {
    last = last.map((p, i) => Math.round((p + extraPer1000[i]) * 100) / 100);
    all.push(last);
    levels.push(`${(k * 1000 + 1).toLocaleString()}-${((k + 1) * 1000).toLocaleString()}`);
  }
  return {
    id: 'embroidery', name: 'Embroidery', levelLabel: 'Stitches', levels,
    qtyBreaks: [1, 18, 42, 72, 144, 288, 600, 1000, 1500],
    prices: grid(all),
    setup: { mode: 'perLevel', label: 'Digitizing', fees: levels.map((_, i) => (i <= 2 ? digitizeSmall : digitizeLarge)), waiveOverQty: null },
    adders
  };
}

const SCREEN_BREAKS = [6, 24, 50, 76, 100, 151, 215, 360, 500, 1000, 2000];
const COLORS8 = ['1', '2', '3', '4', '5', '6', '7', '8'];
const HT_BREAKS = [1, 6, 25, 50, 100, 150, 250, 500, 1000];
const HT_SIZES = ['4x4', '6x6', '12x6', '12x12'];

function build({ screen, screenFee, screenWaiveOver, nonStd, silicone, siliconeFee, siliconeNonStd, specialty,
  emb, embExtra, digSmall, digLarge, puff, hardHoop, heavyJacket, dtf, vinyl, specialtyVinyl, spht, sphtFee, laser, patch, patchBreaks }) {
  return {
    markupTiers: [
      { minQty: 1, multiplier: 1.6 },
      { minQty: 48, multiplier: 1.45 },
      { minQty: 144, multiplier: 1.35 }
    ],
    sizes: ['YXS', 'YS', 'YM', 'YL', 'YXL', 'XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL', 'OSFA'],
    sizeUpcharges: { '2XL': 2, '3XL': 3, '4XL': 4, '5XL': 5 },
    methods: [
      {
        id: 'screen', name: 'Screen print', levelLabel: 'Colors', levels: COLORS8, qtyBreaks: SCREEN_BREAKS,
        prices: grid(screen),
        setup: { mode: 'perScreen', label: 'Screens', fee: screenFee, waiveOverQty: screenWaiveOver },
        adders: [
          { id: 'nonstd', name: 'Non-standard location (bags, sleeves, pockets, etc.)', each: nonStd.each, overQty: nonStd.overQty ?? null, eachOver: nonStd.eachOver ?? null },
          { id: 'oversize', name: 'Oversized print (over 12x12)', percent: 50 }
        ]
      },
      {
        id: 'silicone', name: 'Silicone screen print', levelLabel: 'Colors', levels: ['1', '2', '3'],
        qtyBreaks: [1, 25, 50, 75, 150, 300, 500, 1000], prices: grid(silicone),
        setup: { mode: 'perScreen', label: 'Screens', fee: siliconeFee, waiveOverQty: null },
        adders: [
          { id: 'nonstd', name: 'Non-standard location', each: siliconeNonStd },
          { id: 'oversize', name: 'Oversized print (over 12x12)', percent: 50 }
        ]
      },
      {
        id: 'specialty-ink', name: 'Specialty ink (add to a screen print)', levelLabel: 'Ink',
        levels: ['Crystalina / Fluorescent / Soft hand', 'Stretch additive', 'Reflective / Sparkle / Air dry / Glow / Shimmer / Gel / Puff / Suede'],
        qtyBreaks: [1, 100], prices: grid(specialty),
        setup: { mode: 'none', label: 'Setup', waiveOverQty: null }, adders: []
      },
      embroidery(emb, embExtra, digSmall, digLarge, [
        { id: 'puff', name: '3D puff / raised embroidery', each: puff },
        { id: 'hardhoop', name: 'Bags, heavy long sleeves, cuffs, hard to hoop', each: hardHoop },
        { id: 'jacket', name: 'Heavy jackets / Carhartt', each: heavyJacket }
      ]),
      {
        id: 'dtf', name: 'Direct to film (DTF)', levelLabel: 'Size', levels: ['4x4', '8x8', '10x10', '14x14'],
        qtyBreaks: [5, 25, 50, 100, 300, 500], prices: grid(dtf),
        setup: { mode: 'none', label: 'Setup', waiveOverQty: null }, adders: []
      },
      {
        id: 'vinyl', name: 'Vinyl heat transfer', levelLabel: 'Size', levels: HT_SIZES, qtyBreaks: HT_BREAKS, prices: grid(vinyl),
        setup: { mode: 'none', label: 'Setup', waiveOverQty: null },
        adders: [
          { id: 'medweed', name: 'Medium weed', percent: 50 },
          { id: 'hardweed', name: 'Hard weed', percent: 100 },
          { id: 'specvinyl', name: 'Silicone / brick / reflective / puff / glitter / flock / glow vinyl', each: specialtyVinyl }
        ]
      },
      {
        id: 'sp-transfer', name: 'Screen print heat transfer (up to 3 colors)', levelLabel: 'Size', levels: HT_SIZES, qtyBreaks: HT_BREAKS, prices: grid(spht),
        setup: { mode: 'perScreen', label: 'Screens', fee: sphtFee, waiveOverQty: null }, adders: []
      },
      {
        id: 'laser', name: 'Laser engraving', levelLabel: 'Sides', levels: ['1 side', 'Double sided'],
        qtyBreaks: [1, 5, 12, 25, 50, 100], prices: grid(laser),
        setup: { mode: 'none', label: 'Setup', waiveOverQty: null }, adders: []
      },
      {
        id: 'patch', name: 'Embroidered patch', levelLabel: 'Patch size',
        levels: ['Up to 1.0"', '1.01-1.50"', '1.51-2.0"', '2.01-2.5"', '2.51-3.0"', '3.01-3.50"', '3.51-4.0"'],
        qtyBreaks: patchBreaks, prices: patch,
        setup: { mode: 'none', label: 'Setup', waiveOverQty: null },
        adders: [{ id: 'hookloop', name: 'Hook & loop backing', percent: 15 }]
      }
    ]
  };
}

// ---------------- RETAIL ----------------
const retail = build({
  screen: [
    [6.40, 3.45, 2.70, 2.60, 1.85, 1.77, 1.71, 1.67, 1.50, 1.33, 1.10],
    [7.90, 4.35, 2.95, 2.85, 2.15, 2.07, 1.99, 1.82, 1.65, 1.48, 1.30],
    [9.35, 5.95, 4.20, 3.10, 2.45, 2.37, 2.25, 1.97, 1.80, 1.63, 1.45],
    [10.75, 6.70, 4.70, 3.35, 2.75, 2.67, 2.47, 2.12, 1.95, 1.78, 1.60],
    [12.40, 7.30, 5.20, 4.60, 3.05, 2.97, 2.67, 2.27, 2.10, 1.93, 1.75],
    [13.90, 8.20, 6.70, 4.85, 3.35, 3.27, 2.87, 2.42, 2.25, 2.08, 1.90],
    [15.40, 9.00, 6.20, 5.10, 3.65, 3.57, 3.07, 2.57, 2.40, 2.23, 2.05],
    [16.90, 9.40, 6.70, 5.35, 3.95, 3.87, 3.27, 2.72, 2.65, 2.38, 2.20]
  ],
  screenFee: 25, screenWaiveOver: 200, nonStd: { each: 0.75 },
  silicone: [
    [6.50, 4.65, 3.95, 3.80, 3.65, 3.52, 3.40, 3.30],
    [7.50, 5.15, 4.35, 4.10, 3.85, 3.61, 3.50, 3.40],
    [8.50, 5.65, 4.75, 4.40, 4.05, 3.72, 3.60, 3.50]
  ],
  siliconeFee: 30, siliconeNonStd: 0.75,
  specialty: [[0.75, 0.55], [1.25, 0.75], [1.75, 1.00]],
  emb: [
    [7.72, 4.72, 4.50, 3.90, 3.52, 3.37, 3.33, 3.30, 2.85],
    [8.71, 5.12, 4.89, 4.28, 3.89, 3.73, 3.68, 3.64, 3.18],
    [9.70, 5.52, 5.28, 4.66, 4.26, 4.09, 4.03, 3.98, 3.51],
    [10.70, 5.92, 5.67, 5.04, 4.63, 4.45, 4.38, 4.32, 3.84],
    [11.69, 6.32, 6.06, 5.42, 5.00, 4.81, 4.73, 4.66, 4.17],
    [12.67, 6.72, 6.45, 5.80, 5.37, 5.17, 5.08, 5.00, 4.50],
    [13.66, 7.12, 6.84, 6.18, 5.74, 5.53, 5.43, 5.34, 4.83],
    [14.65, 7.52, 7.23, 6.56, 6.11, 5.89, 5.78, 5.68, 5.16],
    [15.64, 7.92, 7.62, 6.94, 6.48, 6.25, 6.13, 6.02, 5.49],
    [16.63, 8.32, 8.01, 7.32, 6.85, 6.61, 6.48, 6.36, 5.82],
    [17.62, 8.72, 8.40, 7.70, 7.22, 6.97, 6.83, 6.70, 6.15]
  ],
  embExtra: [0.99, 0.40, 0.39, 0.38, 0.37, 0.36, 0.35, 0.34, 0.33],
  digSmall: 35, digLarge: 50, puff: 2.00, hardHoop: 1.00, heavyJacket: 3.00,
  dtf: [
    [5.00, 4.00, 3.75, 3.50, 3.25, 3.00],
    [7.00, 6.00, 4.75, 4.50, 4.25, 4.00],
    [9.00, 5.75, 6.75, 6.50, 6.25, 6.00],
    [12.00, 9.55, 8.80, 8.50, 8.25, 8.00]
  ],
  vinyl: [
    [6.50, 6.25, 5.00, 4.75, 3.75, 3.25, 3.00, 2.75, 2.25],
    [7.50, 7.25, 6.00, 5.75, 4.75, 4.25, 4.00, 3.75, 3.25],
    [9.50, 9.25, 9.25, 7.75, 6.75, 6.25, 6.00, 5.75, 5.25],
    [11.50, 11.25, 11.25, 9.75, 8.75, 8.25, 7.00, 6.75, 6.25]
  ],
  specialtyVinyl: 1.50,
  spht: [
    [6.00, 4.50, 3.75, 3.50, 3.25, 3.00, 2.75, 2.50, 2.00],
    [7.00, 5.50, 4.75, 4.50, 4.25, 4.00, 3.75, 3.50, 3.00],
    [9.00, 7.50, 6.75, 6.50, 6.25, 6.00, 5.75, 5.50, 5.00],
    [13.00, 11.50, 7.75, 7.50, 7.25, 7.00, 6.75, 6.50, 6.00]
  ],
  sphtFee: 25,
  laser: [[25, 20, 17, 16, 15, 14], [30, 25, 22, 21, 20, 19]],
  patchBreaks: [25, 50, 100, 200, 300, 500, 1000, 2000, 5000, 10000],
  patch: [ // already one row per quantity break
    [7.75, 8.75, 10.75, 11.75, 12.75, 13.75, 14.75],
    [4.20, 5.25, 6.25, 7.25, 8.30, 9.35, 12.35],
    [3.40, 4.15, 4.80, 5.50, 6.20, 6.90, 7.60],
    [2.75, 3.10, 3.40, 3.85, 4.20, 4.55, 4.95],
    [2.65, 2.95, 3.25, 3.60, 3.90, 4.20, 4.50],
    [2.55, 1.80, 2.10, 2.35, 2.60, 2.85, 3.15],
    [1.50, 1.75, 2.00, 2.20, 2.45, 2.65, 2.90],
    [1.45, 1.65, 1.85, 2.05, 2.25, 2.45, 2.70],
    [1.40, 1.60, 1.80, 2.00, 2.20, 2.40, 2.55],
    [1.35, 1.55, 1.70, 1.85, 2.05, 2.25, 2.40]
  ]
});

// Wholesale and BYU share these tables (identical on both sheets).
const WHOLESALE_EMB = [
  [5.15, 3.15, 3.00, 2.60, 2.35, 2.25, 2.22, 2.20, 1.90],
  [5.45, 3.35, 3.15, 3.00, 2.85, 2.75, 2.65, 2.60, 2.25],
  [6.40, 3.70, 3.50, 3.30, 3.15, 3.05, 2.95, 2.90, 2.50],
  [6.55, 4.15, 3.95, 3.65, 3.55, 3.45, 3.35, 3.20, 2.70],
  [7.00, 4.50, 4.20, 3.90, 3.85, 3.80, 3.75, 3.60, 3.10],
  [7.50, 4.80, 4.55, 4.25, 4.20, 4.15, 4.10, 3.85, 3.35],
  [7.95, 5.30, 4.85, 4.60, 4.55, 4.50, 4.35, 4.25, 3.65],
  [8.30, 5.75, 5.25, 5.10, 5.05, 4.95, 4.90, 4.60, 3.95],
  [9.05, 6.10, 5.60, 5.55, 5.45, 5.35, 5.25, 5.05, 4.35],
  [9.35, 6.55, 6.00, 5.95, 5.90, 5.70, 5.65, 5.30, 4.55],
  [10.00, 7.00, 6.45, 6.40, 6.30, 6.20, 6.10, 5.70, 4.90]
];
const WHOLESALE_COMMON = {
  silicone: [
    [5.50, 3.65, 2.95, 2.80, 2.65, 2.52, 2.40, 2.30],
    [6.50, 4.15, 3.35, 3.10, 2.85, 2.61, 2.50, 2.40],
    [7.50, 4.65, 3.75, 3.40, 3.05, 2.72, 2.60, 2.50]
  ],
  siliconeFee: 25, siliconeNonStd: 0.50,
  specialty: [[0.50, 0.35], [1.00, 0.50], [1.50, 0.75]],
  emb: WHOLESALE_EMB,
  embExtra: [0.99, 0.40, 0.39, 0.38, 0.37, 0.36, 0.35, 0.34, 0.33],
  digSmall: 25, digLarge: 35, puff: 1.50, hardHoop: 0.50, heavyJacket: 3.00,
  dtf: [
    [2.95, 2.61, 2.56, 2.25, 1.75, 1.45],
    [4.20, 3.70, 3.10, 2.75, 2.35, 1.95],
    [6.35, 5.75, 4.95, 4.60, 4.15, 3.95],
    [10.25, 9.55, 8.80, 8.25, 7.75, 5.85]
  ],
  vinyl: [
    [5.50, 1.65, 1.58, 1.50, 1.43, 1.39, 1.35, 1.32, 1.28],
    [6.60, 2.38, 2.27, 2.16, 2.05, 2.00, 1.94, 1.89, 1.84],
    [8.80, 3.68, 3.52, 3.35, 3.19, 3.10, 3.01, 2.83, 2.75],
    [13.20, 6.30, 6.01, 5.73, 5.44, 5.30, 5.15, 5.01, 4.85]
  ],
  specialtyVinyl: 1.00,
  spht: [
    [5.00, 2.70, 2.60, 2.55, 2.20, 2.05, 1.95, 1.90, 1.85],
    [6.00, 3.20, 3.10, 3.05, 3.00, 2.90, 2.85, 2.80, 2.75],
    [8.00, 4.35, 3.60, 3.55, 3.50, 3.45, 3.40, 3.35, 3.30],
    [12.00, 6.75, 5.75, 5.50, 5.25, 5.00, 4.90, 4.80, 4.70]
  ],
  sphtFee: 20,
  laser: [[20, 17, 15, 14, 13, 12], [25, 22, 20, 19, 18, 17]],
  patchBreaks: [6, 25, 50, 100, 200, 300, 500, 1000, 2000, 5000, 10000],
  patch: [
    [5.75, 6.75, 8.75, 9.75, 10.75, 11.75, 12.75],
    [2.17, 3.14, 4.18, 5.23, 6.26, 7.33, 8.37],
    [1.39, 2.11, 2.79, 3.50, 4.18, 4.87, 5.58],
    [1.04, 1.54, 2.06, 2.58, 3.10, 3.62, 4.12],
    [0.74, 1.09, 1.39, 1.82, 2.16, 2.54, 2.91],
    [0.63, 0.93, 1.26, 1.56, 1.89, 2.18, 2.51],
    [0.54, 0.81, 1.06, 1.32, 1.58, 1.84, 2.13],
    [0.47, 0.71, 0.96, 1.19, 1.42, 1.64, 1.91],
    [0.41, 0.63, 0.84, 1.04, 1.26, 1.45, 1.68],
    [0.39, 0.59, 0.79, 0.97, 1.17, 1.37, 1.56],
    [0.36, 0.53, 0.69, 0.86, 1.04, 1.22, 1.39]
  ]
};

// ---------------- CONTRACT WHOLESALE ----------------
const wholesale = build({
  ...WHOLESALE_COMMON,
  screen: [
    [4.30, 2.85, 1.55, 1.28, 1.11, 1.02, 0.95, 0.90, 0.80, 0.69, 0.66],
    [5.40, 3.75, 2.40, 1.80, 1.40, 1.20, 1.02, 0.92, 0.88, 0.77, 0.73],
    [7.15, 4.60, 3.15, 2.40, 1.60, 1.45, 1.12, 1.03, 0.95, 0.86, 0.79],
    [9.50, 5.85, 3.95, 2.90, 2.00, 1.80, 1.45, 1.14, 1.00, 0.94, 0.83],
    [11.75, 6.95, 4.75, 3.55, 2.40, 2.10, 1.70, 1.33, 1.15, 1.01, 0.92],
    [14.00, 7.95, 5.65, 4.20, 2.85, 2.50, 1.98, 1.52, 1.30, 1.10, 1.00],
    [14.60, 8.45, 5.95, 4.45, 3.00, 2.55, 2.05, 1.59, 1.37, 1.11, 1.02],
    [14.95, 8.75, 6.20, 4.65, 3.20, 2.70, 2.12, 1.63, 1.40, 1.13, 1.07]
  ],
  screenFee: 20, screenWaiveOver: 100,
  nonStd: { each: 0.55, overQty: 100, eachOver: 0.40 }
});

// ---------------- BYU ----------------
const byu = build({
  ...WHOLESALE_COMMON,
  screen: [
    [4.00, 2.15, 1.45, 1.30, 1.15, 1.02, 0.91, 0.80, 0.75, 0.67, 0.64],
    [5.00, 2.65, 1.85, 1.60, 1.35, 1.11, 1.01, 0.90, 0.85, 0.75, 0.71],
    [6.00, 3.15, 2.25, 1.90, 1.55, 1.22, 1.11, 1.00, 0.93, 0.84, 0.77],
    [7.00, 3.65, 2.65, 2.20, 1.75, 1.32, 1.21, 1.10, 0.96, 0.92, 0.81],
    [8.00, 4.05, 3.15, 2.50, 1.95, 1.42, 1.31, 1.20, 1.10, 0.98, 0.90],
    [9.00, 4.65, 3.55, 2.80, 2.15, 1.52, 1.41, 1.30, 1.20, 1.07, 0.98],
    [10.00, 5.05, 3.95, 3.10, 2.35, 1.62, 1.51, 1.40, 1.30, 1.09, 1.00],
    [11.00, 5.45, 4.35, 3.40, 2.55, 1.72, 1.61, 1.50, 1.37, 1.11, 1.05]
  ],
  screenFee: 15, screenWaiveOver: 100,
  nonStd: { each: 0.50 }
});

// Cells corrected on Dec 31, 2026 (typos and prices out of line with the rest of the sheet): lib/pricefixes.js.
const { apply } = require('./lib/pricefixes');
apply('retail', retail); apply('wholesale', wholesale); apply('byu', byu);

module.exports = { retail, wholesale, byu };
