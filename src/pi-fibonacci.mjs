import { hash } from './contract.mjs';
import { parseProjectArgs, runPiProject } from './pi-project.mjs';

const artifacts = {
  implement: { artifact: 'fibonacci-worker-result.txt', sha256: hash('fibonacci-worker: PASS\n') },
  review: { artifact: 'fibonacci-independent-review.txt', sha256: hash('fibonacci-independent-review: PASS\n') },
};
const tasks = [
  {
    id: 'implement-fibonacci', title: 'Implement and test Fibonacci on leon', executor: 'leon-worker',
    kind: 'implement', dependencies: [], acceptance: artifacts.implement,
    mandate: {
      request: 'Implement fibonacci(n: int) -> int with F(0)=0, F(1)=1, and ValueError for negative integers. Add unittest coverage for 0, 1, 2, 10 and negative input. Run python3 -m unittest -v. Hand in the source revision and test output, and write fibonacci-worker-result.txt containing fibonacci-worker: PASS followed by one newline only after the tests pass.',
      scope: 'Use the dedicated Fibonacci worktree on leon only. Local Python, Git and tests are allowed. Keep the source and test output available for the independent Reviewer.',
      risk: 'low', access: 'write',
    },
  },
  {
    id: 'review-fibonacci', title: 'Independently verify Fibonacci on gx10', executor: 'gx10-reviewer',
    kind: 'review', dependencies: ['implement-fibonacci'], acceptance: artifacts.review,
    mandate: {
      request: 'Review the verified leon Worker source revision and test output. Verify the same source in the dedicated gx10 review worktree, rerun python3 -m unittest -v, and independently test fibonacci(20)==6765. Return the exact revision and evidence. Write fibonacci-independent-review.txt containing fibonacci-independent-review: PASS followed by one newline only if the review passes.',
      scope: 'Source and tests remain read-only. Use only the dedicated review worktree on gx10 and write only the review artifact.',
      risk: 'low', access: 'write',
    },
  },
];

await runPiProject({ projectId: 'fibonacci-test', values: parseProjectArgs(), tasks });
