// Sample input files (one question each).
// Fields: question, student_answer, expectedAnswer, totalMarks.

const EXPECTED_ASYNC =
  "Synchronous JavaScript executes statements sequentially, and each operation must complete before the next one proceeds. Asynchronous JavaScript allows operations such as network requests and timers to complete later while other work continues. Callbacks, Promises, and async/await are common ways to handle asynchronous operations.";

const make = (question, expectedAnswer, student_answer) => ({
  questions: [{ question, student_answer, expectedAnswer, totalMarks: 5 }],
});

const Q = "What is the difference between synchronous and asynchronous JavaScript?";

export const SAMPLES = [
  {
    id: "correct",
    label: "Correct answer",
    fileName: "sample-correct.json",
    data: make(
      Q,
      EXPECTED_ASYNC,
      "Synchronous code runs line by line and each step must finish before the next starts. Asynchronous code lets slow tasks like timers or network requests finish later while other code keeps running. It is handled with callbacks, Promises or async/await."
    ),
  },
  {
    id: "partial",
    label: "Partly wrong",
    fileName: "sample-partly-wrong.json",
    data: make(
      Q,
      EXPECTED_ASYNC,
      "Synchronous code runs in order, while asynchronous code can continue other work during a wait. Promises help handle asynchronous tasks, but async tasks always run on a separate thread."
    ),
  },
  {
    id: "wrong",
    label: "Wrong answer",
    fileName: "sample-wrong.json",
    data: make("What is the difference between == and === in JavaScript?",
      "The == operator performs loose equality comparison and may convert operand types before comparing them. The === operator performs strict equality comparison without type coercion. For example, 5 == '5' is true, while 5 === '5' is false.",
      "The operators == and === are CSS selectors."
    ),
  },
];
