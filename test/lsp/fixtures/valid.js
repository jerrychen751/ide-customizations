/**
 * Adds two numbers.
 * @param {number} a The first one.
 * @param {number} b The second one.
 * @returns {number} Their sum.
 */
function add(a, b) {
  return a + b;
}

function greet(name) {
  const settings = {};
  settings.greeting = `Hello, ${name}`;
  return settings.greeting;
}

console.log(add(1, 2).toFixed(1), greet("you"));
