// Stands in for an editor: starts all servers, prints its folder and their process ids, and waits to be killed.
import { startService } from '../harness.ts';

const { service, folder, check } = await startService();
await check('```c\nint a;\n```\n```python\nb = 1\n```\n```js\nlet c;\n```');
process.stdout.write(`${JSON.stringify({ folder, pids: service.getServerPids() })}\n`);
setInterval(() => undefined, 1000);
