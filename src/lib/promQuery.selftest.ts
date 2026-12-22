import { builderOptionsForType, buildBuilderExpr, defaultPromExpr } from './promQuery.js';

let failures = 0;
function check(name: string, condition: boolean, detail = '') {
  if (!condition) {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ' · ' + detail : ''}`);
  } else {
    console.log(`PASS  ${name}`);
  }
}

const counter = builderOptionsForType('counter');
check('B1 counter defaults/restrictions',
  counter.defaultTimeFn === 'rate' && counter.defaultSpaceFn === 'sum' &&
  counter.timeFns.includes('rate') && counter.timeFns.includes('increase') && counter.timeFns.includes('irate') &&
  !counter.timeFns.includes('avg_over_time') && counter.spaceFns.length === 1 && counter.spaceFns[0] === 'sum',
  JSON.stringify(counter));

const gauge = builderOptionsForType('gauge');
check('B1 gauge defaults/restrictions',
  gauge.defaultTimeFn === '' && gauge.defaultSpaceFn === 'avg' &&
  !gauge.timeFns.includes('rate') && gauge.timeFns.includes('avg_over_time') &&
  gauge.spaceFns.includes('avg') && gauge.spaceFns.includes('max') && !gauge.spaceFns.includes('rate'),
  JSON.stringify(gauge));

const histogram = builderOptionsForType('histogram');
check('B1 histogram defaults/restrictions',
  histogram.defaultTimeFn === 'rate' && histogram.defaultSpaceFn === 'p90' &&
  JSON.stringify(histogram.timeFns) === JSON.stringify(['rate', 'increase']) &&
  histogram.spaceFns.includes('p90') && histogram.spaceFns.includes('p95') && histogram.spaceFns.includes('p99') &&
  histogram.spaceFns.includes('sum'),
  JSON.stringify(histogram));

const summary = builderOptionsForType('summary');
check('B1 summary defaults/restrictions',
  summary.defaultTimeFn === 'rate' && summary.defaultSpaceFn === 'sum' &&
  summary.timeFns.includes('rate') && summary.timeFns.includes('increase') &&
  summary.timeFns.includes('avg_over_time') && summary.timeFns.includes('max_over_time') &&
  summary.spaceFns.includes('sum') && summary.spaceFns.includes('avg') && summary.spaceFns.includes('max'),
  JSON.stringify(summary));

const unknown = builderOptionsForType('unknown-custom');
check('B1 unknown keeps explicit options and never defaults to counter',
  unknown.defaultTimeFn === '' && unknown.defaultSpaceFn === 'avg' &&
  unknown.timeFns.includes('') && unknown.timeFns.includes('rate') && !unknown.defaultTimeFn.includes('rate') &&
  unknown.spaceFns.includes('avg') && unknown.spaceFns.includes('sum'),
  JSON.stringify(unknown));

const metric = (name: string, type: string) => ({ name, type, help: '', unit: '' });
check('B1 buildBuilderExpr defaults for 5 types',
  buildBuilderExpr({ metric: 'requests', type: 'counter' }) === 'sum(rate(requests[5m]))' &&
  buildBuilderExpr({ metric: 'temp', type: 'gauge' }) === 'avg(temp)' &&
  buildBuilderExpr({ metric: 'latency', type: 'histogram' }) === 'histogram_quantile(0.9, sum by (le) (rate(latency_bucket[5m])))' &&
  buildBuilderExpr({ metric: 'rpc', type: 'summary' }) === 'sum(rpc)' &&
  buildBuilderExpr({ metric: 'mystery', type: 'unknown-custom' }) === 'avg(mystery)' &&
  buildBuilderExpr({ metric: 'latency', type: 'histogram', spaceFn: 'p95' }).startsWith('histogram_quantile(0.95, '),
  JSON.stringify([
    buildBuilderExpr({ metric: 'requests', type: 'counter' }),
    buildBuilderExpr({ metric: 'temp', type: 'gauge' }),
    buildBuilderExpr({ metric: 'latency', type: 'histogram' }),
    buildBuilderExpr({ metric: 'rpc', type: 'summary' }),
    buildBuilderExpr({ metric: 'mystery', type: 'unknown-custom' }),
  ]));
check('B1 defaultPromExpr unknown is avg (not counter)',
  defaultPromExpr(metric('mystery', 'unknown')) === 'avg(mystery)' &&
  defaultPromExpr(metric('requests', 'counter')) === 'sum(rate(requests[5m]))');

if (failures > 0) throw new Error(`${failures} promQuery selftest(s) failed`);
console.log('promQuery selftest passed');
