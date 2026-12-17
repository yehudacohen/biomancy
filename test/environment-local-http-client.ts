import { localRequest } from './journey/local-http.ts';
const result = await localRequest(new URL(process.env.TEST_TARGET!), '/probe', 'GET', undefined, process.env.TEST_TOKEN!);
console.log(JSON.stringify(result));
