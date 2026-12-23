import {
  ensureLlmTraceFilter,
  isLlmTraceFilter,
  monitorsPath,
  serviceDetailPath,
  serviceListPath,
  traceDetailPath,
  traceListPath,
} from './surfaceRoutes.js';

let failures = 0;
function check(name: string, condition: boolean, detail = '') {
  if (!condition) {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ' · ' + detail : ''}`);
  } else {
    console.log(`PASS  ${name}`);
  }
}

check('surface route paths are distinct and path-owned',
  traceListPath('llm') === '/llm/traces' && traceListPath('apm') === '/apm/traces' &&
  traceDetailPath('llm', 't/1') === '/llm/traces/t%2F1' && traceDetailPath('apm', 't/1') === '/apm/traces/t%2F1' &&
  serviceListPath('llm') === '/llm/apps' && serviceListPath('apm') === '/apm/services' &&
  serviceDetailPath('llm', 'svc') === '/llm/apps/svc' && serviceDetailPath('apm', 'svc') === '/apm/services/svc' &&
  monitorsPath('llm') === '/llm/monitors' && monitorsPath('apm') === '/monitors');

check('LLM filter helpers always inject kind:llm once',
  isLlmTraceFilter('kind:llm service:a') && isLlmTraceFilter('kind: "llm"') && !isLlmTraceFilter('kind:agent') &&
  ensureLlmTraceFilter('') === 'kind:llm' &&
  ensureLlmTraceFilter('service:a') === 'kind:llm service:a' &&
  ensureLlmTraceFilter('service:a kind:llm') === 'service:a kind:llm' &&
  ensureLlmTraceFilter('kind:llm service:a') === 'kind:llm service:a');

if (failures > 0) throw new Error(`${failures} surfaceRoutes selftest(s) failed`);
console.log('surfaceRoutes selftest passed');
