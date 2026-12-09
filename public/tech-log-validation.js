// Pure Tech Log Form 1 cross-field validation shared by the browser and Node hooks.
import { minutesToTenths, parseClockMinutes, parseDecimalNumber } from './formulas.js';

const LEG_COUNT = 8;
const EPS = 1e-9;

function hasValue(v) {
  return v !== undefined && v !== null && String(v).trim() !== '';
}

function parseNonNegInt(raw) {
  if (!hasValue(raw)) return null;
  const s = String(raw).trim();
  if (!/^\d{1,12}$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

function parseNonNegDecimal(raw) {
  if (!hasValue(raw)) return null;
  const n = parseDecimalNumber(raw);
  return n !== null && n >= 0 ? n : null;
}

function parseClock(raw) {
  if (!hasValue(raw)) return null;
  const mins = parseClockMinutes(raw, { allowCompact: true });
  return mins !== null && mins <= 1440 ? mins : null;
}

function parseBearingError(raw) {
  if (!hasValue(raw)) return null;
  const cleaned = String(raw).trim().replace(/°\s*$/, '');
  return parseDecimalNumber(cleaned);
}

/**
 * Validate Tech Log Form 1 values and cross-field relationships.
 * Returns `{ ok, issues, errors }` where each issue names `{ fields, message }`.
 */
export function validateTechLogForm1(values = {}) {
  const data = values && typeof values === 'object' ? values : {};
  const issues = [];
  const add = (fields, message) => issues.push({ fields, message });

  // 1. Header counters
  for (const [name, label] of [
    ['airframe_hours_to_date', 'Airframe Hours - To Date'],
    ['apu_to_date', 'APU - To Date'],
    ['apu_this_page', 'APU - This Page'],
  ]) {
    if (hasValue(data[name]) && parseNonNegDecimal(data[name]) === null) {
      add([name], `${label} must be a non-negative number`);
    }
  }
  if (hasValue(data.aircraft_landings_to_date) && parseNonNegInt(data.aircraft_landings_to_date) === null) {
    add(['aircraft_landings_to_date'], 'Aircraft Landings - To Date must be a non-negative whole number');
  }

  // 2. VOR check bearing errors (14 CFR 91.171: +-4 deg VOT/ground, +-6 deg airborne/other)
  const vorType = String(data.vor_check_type || '').trim();
  const isVotOrGround = /^(VOT|GND|GROUND)$/i.test(vorType);
  const maxVorErr = isVotOrGround ? 4 : 6;
  for (const [name, label] of [
    ['vor_brg_error_1', 'VOR Ck - BRG Error #1'],
    ['vor_brg_error_2', 'VOR Ck - BRG Error #2'],
  ]) {
    if (!hasValue(data[name])) continue;
    const errNum = parseBearingError(data[name]);
    if (errNum === null) {
      add([name], `${label} must be a valid bearing error number`);
    } else if (Math.abs(errNum) > maxVorErr + EPS) {
      add(
        vorType ? [name, 'vor_check_type'] : [name],
        `${label} (${errNum}°) exceeds ±${maxVorErr}° limit${isVotOrGround ? ` for ${vorType.toUpperCase()} check` : ''}`,
      );
    }
  }

  // 3. Per-leg rules + 4. Cross-leg Hobbs monotonicity
  let prevHobbsLeg = null;
  let prevHobbsIn = null;

  for (let leg = 1; leg <= LEG_COUNT; leg++) {
    const k = (row) => `leg${leg}_${row}`;
    const tag = `Leg ${leg}`;

    // Duty Start / Stop
    const dutyOutRaw = data[k('duty_start')];
    const dutyInRaw = data[k('duty_stop')];
    if (hasValue(dutyOutRaw) || hasValue(dutyInRaw)) {
      const mOut = parseClock(dutyOutRaw);
      const mIn = parseClock(dutyInRaw);
      if (!hasValue(dutyOutRaw)) add([k('duty_start')], `${tag}: Duty Start is required when Duty Stop is entered`);
      else if (mOut === null) add([k('duty_start')], `${tag}: Duty Start must be a valid time (HH:MM or HHMM)`);
      if (!hasValue(dutyInRaw)) add([k('duty_stop')], `${tag}: Duty Stop is required when Duty Start is entered`);
      else if (mIn === null) add([k('duty_stop')], `${tag}: Duty Stop must be a valid time (HH:MM or HHMM)`);
    }

    // Block OUT / IN
    const blockOutRaw = data[k('block_out')];
    const blockInRaw = data[k('block_in')];
    let blockTenths = null;
    if (hasValue(blockOutRaw) || hasValue(blockInRaw)) {
      const mOut = parseClock(blockOutRaw);
      const mIn = parseClock(blockInRaw);
      if (!hasValue(blockOutRaw)) add([k('block_out')], `${tag}: Block OUT is required when Block IN is entered`);
      else if (mOut === null) add([k('block_out')], `${tag}: Block OUT must be a valid time (HH:MM or HHMM)`);
      if (!hasValue(blockInRaw)) add([k('block_in')], `${tag}: Block IN is required when Block OUT is entered`);
      else if (mIn === null) add([k('block_in')], `${tag}: Block IN must be a valid time (HH:MM or HHMM)`);
      if (mOut !== null && mIn !== null) {
        let diff = mIn - mOut;
        if (diff < 0) diff += 1440;
        blockTenths = minutesToTenths(diff);
      }
    }

    // Hobbs OUT / IN + cross-leg monotonicity
    const hobbsOutRaw = data[k('hobbs_out')];
    const hobbsInRaw = data[k('hobbs_in')];
    let flightHours = null;
    if (hasValue(hobbsOutRaw) || hasValue(hobbsInRaw)) {
      const hOut = parseNonNegDecimal(hobbsOutRaw);
      const hIn = parseNonNegDecimal(hobbsInRaw);
      if (!hasValue(hobbsOutRaw)) add([k('hobbs_out')], `${tag}: Hobbs OUT is required when Hobbs IN is entered`);
      else if (hOut === null) add([k('hobbs_out')], `${tag}: Hobbs OUT must be a non-negative number`);
      if (!hasValue(hobbsInRaw)) add([k('hobbs_in')], `${tag}: Hobbs IN is required when Hobbs OUT is entered`);
      else if (hIn === null) add([k('hobbs_in')], `${tag}: Hobbs IN must be a non-negative number`);
      if (hOut !== null && hIn !== null) {
        if (hIn + EPS < hOut) {
          add([k('hobbs_in'), k('hobbs_out')], `${tag}: Hobbs IN (${hIn}) cannot be less than Hobbs OUT (${hOut})`);
        } else {
          flightHours = Math.round((hIn - hOut) * 10) / 10;
        }
        if (prevHobbsIn !== null && hOut + EPS < prevHobbsIn) {
          add(
            [k('hobbs_out'), `leg${prevHobbsLeg}_hobbs_in`],
            `${tag}: Hobbs OUT (${hOut}) cannot be less than Leg ${prevHobbsLeg} Hobbs IN (${prevHobbsIn})`,
          );
        }
        prevHobbsLeg = leg;
        prevHobbsIn = hIn;
      }
    }

    // Flight vs Block
    if (flightHours !== null && blockTenths !== null && flightHours > blockTenths + 0.1 + EPS) {
      add(
        [k('hobbs_in'), k('hobbs_out'), k('block_in'), k('block_out')],
        `${tag}: Total Flight (${flightHours.toFixed(1)}) cannot exceed Total Block (${blockTenths.toFixed(1)})`,
      );
    }

    // Night & IFR hours
    const maxRefHours =
      flightHours !== null && blockTenths !== null
        ? Math.max(flightHours, blockTenths)
        : flightHours !== null
          ? flightHours
          : blockTenths;
    for (const [row, label] of [
      ['night_hours', 'Night Hours'],
      ['ifr_hours', 'IFR Hours'],
    ]) {
      const raw = data[k(row)];
      if (!hasValue(raw)) continue;
      const n = parseNonNegDecimal(raw);
      if (n === null) {
        add([k(row)], `${tag}: ${label} must be a non-negative number`);
      } else if (maxRefHours !== null && n > maxRefHours + 0.1 + EPS) {
        add([k(row)], `${tag}: ${label} (${n}) cannot exceed leg flight/block time (${maxRefHours.toFixed(1)})`);
      }
    }

    // Origin / Destination paired
    const originRaw = data[k('origin')];
    const destRaw = data[k('destination')];
    if (hasValue(originRaw) && !hasValue(destRaw)) {
      add([k('destination')], `${tag}: Destination is required when Origin is entered`);
    } else if (!hasValue(originRaw) && hasValue(destRaw)) {
      add([k('origin')], `${tag}: Origin is required when Destination is entered`);
    }

    // Crew (PIC / SIC / PF)
    const picRaw = data[k('pic')];
    const sicRaw = data[k('sic')];
    const pfRaw = String(data[k('pf')] || '').trim().toUpperCase();
    if (hasValue(picRaw) && hasValue(sicRaw) && String(picRaw).trim().toLowerCase() === String(sicRaw).trim().toLowerCase()) {
      add([k('pic'), k('sic')], `${tag}: PIC and SIC cannot be the same crew member`);
    }
    if (pfRaw === 'S' && hasValue(picRaw) && !hasValue(sicRaw)) {
      add([k('sic'), k('pf')], `${tag}: SIC is required when Pilot Flying is S (SIC)`);
    }

    // Takeoffs & Landings counts
    const cycleRows = [
      ['takeoffs_day', 'Takeoffs Day'],
      ['takeoffs_night', 'Takeoffs Night'],
      ['landings_day', 'Landings Day'],
      ['landings_night', 'Landings Night'],
    ];
    let anyCycleEntered = false;
    let cycleFormatError = false;
    const cycleVals = {};
    for (const [row, label] of cycleRows) {
      const raw = data[k(row)];
      if (!hasValue(raw)) {
        cycleVals[row] = 0;
        continue;
      }
      anyCycleEntered = true;
      const n = parseNonNegInt(raw);
      if (n === null) {
        add([k(row)], `${tag}: ${label} must be a non-negative whole number`);
        cycleFormatError = true;
      } else {
        cycleVals[row] = n;
      }
    }
    if (anyCycleEntered && !cycleFormatError) {
      const totalTo = cycleVals.takeoffs_day + cycleVals.takeoffs_night;
      const totalLdg = cycleVals.landings_day + cycleVals.landings_night;
      if (totalTo !== totalLdg) {
        add(
          [k('takeoffs_day'), k('takeoffs_night'), k('landings_day'), k('landings_night')],
          `${tag}: Total takeoffs (${totalTo}) must equal total landings (${totalLdg})`,
        );
      }
    }

    // Fuel
    for (const [row, label] of [
      ['fuel_used', 'Fuel Used'],
      ['fuel_remaining', 'Fuel Remaining'],
    ]) {
      if (hasValue(data[k(row)]) && parseNonNegDecimal(data[k(row)]) === null) {
        add([k(row)], `${tag}: ${label} must be a non-negative number`);
      }
    }

    // Weight & Balance
    const togwRaw = data[k('togw')];
    const matogwRaw = data[k('matogw')];
    let togwVal = null;
    let matogwVal = null;
    if (hasValue(togwRaw)) {
      const n = parseDecimalNumber(togwRaw);
      if (n === null || n <= 0) add([k('togw')], `${tag}: TOGW must be a positive number`);
      else togwVal = n;
    }
    if (hasValue(matogwRaw)) {
      const n = parseDecimalNumber(matogwRaw);
      if (n === null || n <= 0) add([k('matogw')], `${tag}: MATOGW must be a positive number`);
      else matogwVal = n;
    }
    if (togwVal !== null && matogwVal !== null && togwVal > matogwVal + EPS) {
      add([k('togw'), k('matogw')], `${tag}: TOGW (${togwVal}) cannot exceed MATOGW (${matogwVal})`);
    }

    const cgRaw = data[k('computed_cg')];
    const cgFwdRaw = data[k('cg_fwd')];
    const cgAftRaw = data[k('cg_aft')];
    let cgVal = null;
    let cgFwdVal = null;
    let cgAftVal = null;
    if (hasValue(cgRaw)) {
      const n = parseDecimalNumber(cgRaw);
      if (n === null) add([k('computed_cg')], `${tag}: Computed CG must be a valid number`);
      else cgVal = n;
    }
    if (hasValue(cgFwdRaw)) {
      const n = parseDecimalNumber(cgFwdRaw);
      if (n === null) add([k('cg_fwd')], `${tag}: CG Limit FWD must be a valid number`);
      else cgFwdVal = n;
    }
    if (hasValue(cgAftRaw)) {
      const n = parseDecimalNumber(cgAftRaw);
      if (n === null) add([k('cg_aft')], `${tag}: CG Limit AFT must be a valid number`);
      else cgAftVal = n;
    }
    if (cgFwdVal !== null && cgAftVal !== null && cgFwdVal > cgAftVal + EPS) {
      add([k('cg_fwd'), k('cg_aft')], `${tag}: CG Limit FWD (${cgFwdVal}) cannot exceed CG Limit AFT (${cgAftVal})`);
    }
    if (cgVal !== null) {
      if (cgFwdVal !== null && cgVal + EPS < cgFwdVal) {
        add([k('computed_cg'), k('cg_fwd')], `${tag}: Computed CG (${cgVal}) is forward of FWD limit (${cgFwdVal})`);
      }
      if (cgAftVal !== null && cgVal > cgAftVal + EPS) {
        add([k('computed_cg'), k('cg_aft')], `${tag}: Computed CG (${cgVal}) is aft of AFT limit (${cgAftVal})`);
      }
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    errors: issues.map((i) => i.message),
  };
}

export function validateTechLogForm1Errors(values = {}) {
  return validateTechLogForm1(values).errors;
}
