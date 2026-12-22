Correct code that notes show only in part. No block here may have a finding.

## Several languages

```cuda
int* d;
cudaMalloc(&d, 4);
cudaMemcpy(d, d, 4, cudaMemcpyHostToDevice);
```

```cuda
int i = threadIdx.x + blockIdx.x * blockDim.x;
__shared__ int buffer[4];
buffer[0] = i;
__syncthreads();
```

```cuda
__device__ int twice(int x) { return 2 * x; }
std::vector<int> sizes{1, 2};
for (int size : sizes) printf("%d", size);
```

```cuda
__global__ void fill(int* a) {
  a[threadIdx.x] = 0;
}
int* d;
cudaMalloc(&d, 4);
fill<<<1, 4>>>(d);
```

```cpp
std::vector<int> v = {3, 1, 2};
std::sort(v.begin(), v.end(), [](int a, int b) { return a > b; });
std::cout << v.size() << "\n";
```

```cpp
int x = 5;
return x;
```

```cpp
template <typename T>
T add(T a, T b) {
  return a + b;
}
auto sum = add(1, 2);
std::println("{}", sum);
```

```c
int *p = malloc(4 * sizeof *p);
assert(p != NULL);
free(p);
```

```c
pid_t pid = fork();
if (pid == 0) {
  execlp("ls", "ls", (char *)NULL);
}
waitpid(pid, NULL, 0);
```

```python
    def scale(self, x):
        return self.factor * x
```

```js
const fs = require('fs');
fs.readFileSync('x');
process.exit(1);
```

```js
import { test } from 'node:test';
test('x', () => {});
```

```js
const user = {};
user.name = "a";
let total;
total = 1;
document.title = user.name + total;
```

```jsx
const App = ({ title }) => <h1 className="big">{title}</h1>;
```

```ts
let ids: number[] = [];
for (const id of ids) console.log(id.toFixed(2));
```

## Statements

```cpp
if (std::rand()) {
  std::puts("a");
}

// otherwise
else {
  std::puts("b");
}
```

```cpp
do {
  std::puts("a");
}
while (std::rand());
```

```cpp
try {
  std::puts("a");
}
catch (const std::exception& e) {
  std::puts(e.what());
}
```

```cpp
retry:
  if (std::rand()) goto retry;
```

```cpp
switch (std::rand()) {
case'{':
  std::puts("a");
  [[fallthrough]];
default:
  std::puts("b");
}
```

```cpp
std::string s = std::string("a")
  .append("b")
  .append("c");
std::cout << s;
```

```cpp
int v = [&] {
  return 3;
}();
std::cout << v;
```

```cpp
std::vector<std::thread> workers;
for (int i = 0; i < 3; i++)
  workers.emplace_back([i] {
    std::cout << i;
  });
for (auto& worker : workers) worker.join();
```

```cpp
int i = 0, j = 1;
if (i) return {i, j};
```

```cpp
std::pair<int, int> p{
  1,
  2
};
std::cout << p.first;
```

```cpp
std::map<int, int> m;
auto [it, ok] = m.insert({1, 2});
for (auto& [k, v] : m) std::cout << k << v << ok << it->second;
```

```c
int n = 5;
int a[n];
a[0] = n;
printf("%d", a[0]);
```

```c
pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
pthread_mutex_lock(&lock);
```

## Functions and types next to statements

```cpp
std::vector<int> values(10);
int sum() {
  int s = 0;
  for (int x : values) s += x;
  return s;
}
std::cout << sum();
```

```cpp
auto f = [](int x) {
  return x + 1;
};
int g(int y) {
  return f(y);
}
std::cout << g(3);
```

```cpp
std::cout << "a";
int counter = 0;
void increment() {
  counter++;
}
increment();
```

```cpp
int s = 0; for (int i = 0; i < 3; i++) s += i;
void f() {}
f();
```

```cpp
int (*negate)(int) = nullptr;
int apply(int x) { return negate(x); }
apply(1);
```

```cpp
[[maybe_unused]] int k = 3;
alignas(64) std::atomic<int> x;
__attribute__((aligned(16))) int z[4];
int get() { return k + z[0] + x; }
get();
```

```cpp
std::unique_ptr<int[]> buffer = std::make_unique<int[]>(3);
decltype(buffer) other;
int get() { return buffer[0] + (other ? 1 : 0); }
get();
```

```cpp
std::map<int, std::vector<std::pair<int, std::vector<int>>>> m;
std::size_t get() { return m.size(); }
get();
```

```cpp
struct Item {
  int weight;
};
std::vector<int> dist(10);
auto cmp = [&](int a, int b) { return dist[a] > dist[b]; };
std::priority_queue<int, std::vector<int>, decltype(cmp)> queue(cmp);
```

```cpp
std::puts("a");
constexpr int N = 4;
struct S {
  int d[N];
};
S s{};
static_assert(N == 4);
std::cout << s.d[0];
```

```cpp
struct Counter { static int value; Counter(); };
int Counter::value = 3;
Counter::Counter() = default;
Counter c;
std::cout << c.value;
```

```cpp
struct Q { int x; int operator()(int) const; };
int Q::operator()(int a) const {
  return a + x;
}
bool operator<(const Q& a, const Q& b) {
  return a.x < b.x;
}
std::ostream& operator<<(std::ostream& os, const Q& q) {
  return os << q.x;
}
Q q{1};
std::cout << q << q(1);
```

```cpp
template <typename T>
concept Number = std::is_arithmetic_v<T>;
template <Number T>
T add(T a, T b) {
  return a + b;
}
std::enable_if_t<sizeof(int) == 4, int> four() {
  return 4;
}
std::cout << add(1, four());
```

```cpp
extern "C" {
int c_function(int);
}
extern "C" int other_c_function(int);
std::cout << c_function(1) + other_c_function(2);
```

```c
struct node {
  int value;
  struct node *next;
};

struct node *head = malloc(sizeof(struct node));
```

```c
float x = 1.0f;
puts("a");
union {
  float f;
  uint32_t u;
} v = { .f = x };
printf("%u", v.u);
```

```c
volatile sig_atomic_t stop = 0;
void handle(int s) { stop = s; }
signal(SIGINT, handle);
```

```c
static int add(int a, int b);
int r = add(1, 2);
printf("%d", r);
static int add(int a, int b) {
  return a + b;
}
```

## Macros and conditionals

```cpp
#define COLORS X(RED) X(GREEN)
#define X(name) name,
enum Color { COLORS };
#undef X
#define X(name) #name,
const char* names[] = { COLORS };
#undef X
std::puts(names[RED]);
```

```cpp
#define FOR(i, n) for (int i = 0; i < n; i++)
FOR(i, 3) {
  std::cout << i;
}
```

```cpp
#define SIZE 3
int first[SIZE];
std::cout << first;
#undef SIZE
#define SIZE 4
int second[SIZE];
std::cout << second;
```

```cpp
#ifdef DEBUG
for (int i = 0; i < 3; i++) {
#else
for (int i = 0; i < 9; i++) {
#endif
  std::cout << i;
}
```

```cpp
std::printf("%d",
#ifdef DEBUG
  1
#else
  2
#endif
);
```

```cpp
#if 1
int limit = 3;
#endif
int get() { return limit; }
std::cout << get();
```

```cpp
#if 0
It's prose {
#endif
int f() {
  return 1;
}
std::cout << f();
```

```cpp
struct B { int x; };
#pragma pack(push, 1)
struct A { int x; };
#pragma pack(pop)
A a{1};
std::cout << a.x;
```

```cpp
#define SIZE 4
#include <array>
std::array<int, SIZE> values{};
values[0] = 1;
```

```cpp
#ifndef A_H
#define A_H
class A {
  int x_;
public:
  explicit A(int x);
  int x() const { return x_; }
};
inline A::A(int x)
  : x_{x}
{
}
std::ostream& operator<<(std::ostream& os, const A& a);
#endif
```

## Literals

```cpp
char8_t c = u8'x';
if (c == u8'{') {
  std::puts("a");
}
std::puts("b");
```

```cpp
wchar_t c = L'{';
int big = 1'000'000 + 0xA'B;
std::cout << big << (c == L'a');
```

```cpp
const wchar_t* w = LR"(" {{ )";
auto u = u8R"x(")" {{ )x";
std::cout << (w != nullptr) << (u != nullptr);
```

## Complete code without a function around it

```cpp
constexpr int N = 4;
using Values = std::array<int, N>;
static_assert(N == 4);
```

```cpp
std::unique_ptr<int> make(int x);
```

```cpp
class Node;
using NodePointer = std::shared_ptr<Node>;
```

```cpp
class Solution {
public:
  int solve() { return 1; }
};

int main() {
  Solution solution;
  return solution.solve();
}
```

```cpp
decltype(auto) f() {
  return 1;
}
auto g(int x) -> std::vector<int> {
  return {x};
}
int main() try {
  return f() + static_cast<int>(g(1).size());
} catch (...) {
  return 1;
}
```

```c
struct node;
typedef struct node node_t;
node_t *make(int value);
```

```c
void
swap(int *a, int *b)
{
  int t = *a;
  *a = *b;
  *b = t;
}

int
main(void)
{
  return 0;
}
```

## Names from less common headers

```cpp
std::regex pattern("a+");
std::filesystem::path path = "/tmp";
std::cout << std::regex_match("aa", pattern) << path << std::numbers::pi << std::popcount(7u);
```

```cpp
std::counting_semaphore<4> slots(4);
std::latch done(1);
std::any value = 1;
std::complex<double> z(1, 2);
slots.acquire();
done.count_down();
std::cout << std::any_cast<int>(value) << z << std::toupper('a');
```

## CUDA

```cuda
__device__ int twice(int x) {
  return 2 * x;
}
int y = twice(2);
```

```cuda
float* in;
float* out;
int i = threadIdx.x;
__device__ float square(float x) {
  return x * x;
}
out[i] = square(in[i]);
```

```cuda
__device__ float square(float x) {
  return x * x;
}
float y = square(3.0f);
printf("%f", y);
```

```cuda
void check(const float* values, uint32_t count) {
  assert(count > 0);
  float smallest = FLT_MAX;
  for (uint32_t i = 0; i < count; i++) smallest = fminf(smallest, values[i]);
  printf("%f\n", smallest);
}
__global__ void show(int limit) {
  assert(limit < INT_MAX);
  printf("%d\n", threadIdx.x);
}
```

```cuda
const int N = 4;
__device__ float buffer[N];
float* d;
cudaMalloc(&d, N * sizeof(float));
```

```cuda
const int N = 4;
__shared__ float b[N];
b[threadIdx.x] = 0;
__syncthreads();
```

```cuda
dim3 blockDim(32);
__global__ void k() {}
k<<<1, blockDim>>>();
```

```cuda
template <typename T>
__global__ void fill(T* p) {
  p[threadIdx.x] = 1;
}
float* d;
fill<float><<<1, 32>>>(d);
```

## Python

```python
from __future__ import annotations
while True:
    print("a")
```

```python
from __future__ import annotations
import os
os._exit(1)
```

```python
assert False
```

```python
    # A comment further out
        def scale(self, x):
            return self.factor * x
```

```python
total = 1
return total
```

```python
import asyncio
result = await asyncio.sleep(1)
yield result
```

```python
import asyncio
async def count():
    yield 1
async with asyncio.Lock():
    print([i async for i in count()])
```

```python
def get_name(self) -> str:
    return "a"
```

```python
def __init__(self, name):
    super().__init__()
    self.name = name
```

## TypeScript and JavaScript

```ts
const sorted = [3, 1].toSorted();
const byParity = Object.groupBy([1, 2], (n) => (n % 2 ? "odd" : "even"));
const { promise } = Promise.withResolvers<number>();
console.log(sorted, byParity, promise);
```

```js
const timer = setImmediate(() => console.log(__dirname, __filename, global));
clearImmediate(timer);
```

```ts
let pause: NodeJS.Timeout | undefined;
```

```js
let clicks = 0;
const start = new Date();
let slide = document.getElementById("first");
document.querySelector("#search").addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  clicks++;
  document.getElementById("count").textContent = clicks;
  localStorage.setItem("clicks", clicks);
  slide = slide.nextElementSibling;
  slide.style.opacity = 0.5;
  console.log(new Date() - start, Math.floor("5.2"), isNaN("a"));
  window.location = "/login";
});
```

```js
let state = { count: 1 };
let result = "";
result = state.count;
state = { count: 2, name: "a" };
const data = new FormData();
data.append("id", 5);
```

```js
const form = document.querySelector("form.login");
const field = document.getElementById("name");
form.addEventListener("submit", (event) => {
  event.preventDefault();
  window.lastUser = { name: field.value, data: new FormData(event.target) };
  form.style.color = "red";
  form.reset();
  if (!document.body.contains(event.target)) field.select();
  field.parentNode.classList.add("open");
  document.getElementById("list").childNodes[0].innerText = "a";
});
```

```js
function find(id) {
  const error = new Error(`No ${id}`);
  error.status = 404;
  throw error;
}
find(1);
```

```js
const age = 5;
if (age == "5" && age != "6" && localStorage.getItem("age") == 5) console.log(true == 1);
let word = "5";
word++;
var words = "b,a";
words = words.split(",");
words.sort();
console.log(words.join(), words?.map(String));
var words = 1;
const ages = new Map([["name", "Alice"], ["age", 30]]);
function createUser({ name, email }) {
  return [name, email, ages];
}
createUser({ name: "Alice" });
if (prompt("Age?") >= 18) console.log("adult");
const choice = { list: "a,b" };
choice.list = choice.list.split(",");
choice.list.sort();
```

```js
const name = "Alice";
console.log(name.toUpperCase());
class Node {
  constructor(value) {
    this.value = value;
    this.next = null;
  }
}
const head = new Node(1);
head.next = new Node(2);
let status = "a", event = 1;
const history = [];
history.push(head.next.value);
console.log(this);
this.first = 1;
```

```jsx
import { join } from "node:path";
const [first, second] = [join("a"), 2];
const { width, height } = { width: 1, height: 2 };
const small = 1, large = 2;
const separator = ";", open = "(", close = ")";
console.log(small, separator);
const {
  third,
  fourth: { fifth },
} = { third: 3, fourth: { fifth: 5 } };
function App() {
  return <b>{first}</b>;
}
```

```ts
import { join } from "node:path";
interface Node { value: number; left?: Node }
type Request = { id: number };
enum Kind { Small, Large }
const root: Node = { value: 1 };
console.log(root.left);
export async function load() { return join("a"); }
abstract class Shape { abstract getArea(): number; }
const width = 1, height = 2;
console.log(this.name);
```

```ts
declare module "some-package" {
  export const version: string;
}
declare global {
  interface Window { app: number }
}
window.app = 1;
```

```js
const day = "Monday";
switch (day) {
  case "Tuesday":
    break;
}
const size = 10;
if (size === 5) console.log([] == false, [1] == 1);
let callback = "x";
callback = () => 1;
callback();
let values = 5;
values = [1, 2];
for (const each of values) console.log(each);
let settings = [];
settings = { size: 1 };
let found = [1];
found = {};
found.name = "a";
```

```js
function Animal(name) {
  this.name = name;
}
Animal.prototype.speak = function () {
  return this.name;
};
function Dog(name) {
  Animal.call(this, name);
}
Dog.prototype = Object.create(Animal.prototype);
Dog.prototype.constructor = Dog;
const dog = new Dog("Rex");
console.log(dog.speak(), dog.name);
const user = { name: "Alice", greet: () => console.log(this.name) };
user.greet();
const anything = new Proxy({}, { get: (target, key) => [target, key] });
anything.goes;
```

```ts
function resolve(input: string, base?: string): string;
class Point {
  constructor(x: number, y: number);
  length(): number;
}
```

```js
// A reply of the server.
{
  "id": 1, // unique
  "tags": ["a"],
  owner: { name: "Alice" }
}
```

```js
{ ...globalThis, label: "a", next: null }
```

```c
static int counter = 0;
static inline int square(int x) {
  return x * x;
}
int next(void) {
  return 1;
}
```

```cpp
static const int size = 3;
namespace {
int half(int n) { return n / 2; }
}
```

```js
var fs = require('fs'),
    path = require('path');
const largest = Math.max(1, Math.abs(2)), smallest = 1;
const module1 = import.meta.dirname ?? import.meta.env.MODE;
const interface = largest;
fs.readFileSync(module1, interface);
```

```js
const EventEmitter = require('events');
class Chat extends EventEmitter {
  join(user) {
    this.emit('join', user);
  }
}
new Chat({ size: 1 }).on('join', console.log);
```

```ts
import fs from 'node:fs';
class Log extends fs.ReadStream {}
new Log('log.txt').pipe(process.stdout);
type Result = { ok: true; token: string } | { ok: false; reason: string };
export function login(result: Result): string {
  if (!result.ok) return result.reason;
  return result.token;
}
```

```js
function fib(n) {
  return n < 2 ? n : fib(n - 1) + fib(n - 2);
}
function fib(n, memo = {}) {
  if (n in memo) return memo[n];
  return (memo[n] = n < 2 ? n : fib(n - 1, memo) + fib(n - 2, memo));
}
```

```ts
{ id: 1, name: "Ada" }
{ id: 2, name: "Alan", tags: ["a"] }
```

```js
const input = document.querySelector('input'), show = console.log;
input.addEventListener('input', (event) => show(event.target.value));
const observer = new MutationObserver((records) => {
  for (const { target } of records) target.classList.add('seen');
});
```

```js
async function main() {
  await null;
}
function* count() {
  yield 1;
}
```

```ts
namespace Shapes {
  export const sides = 4;
}
```

```js
const size = 1;
const { Agent } = require('node:http');
class Mine extends Agent {}
new Mine({ size }).destroy();
```

```c
static int lockCount = 0;
void lock(void) { lockCount++; }
```

```c
struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons(80)};
inet_pton(AF_INET, "127.0.0.1", &address.sin_addr);
struct addrinfo hints = {0}, *found;
if (getaddrinfo("localhost", "80", &hints, &found) != 0) return 1;
struct pollfd waiting = {.fd = 0, .events = POLLIN};
poll(&waiting, 1, 100);
atomic_int flag = 0;
atomic_fetch_add(&flag, 1);
struct timeval now;
gettimeofday(&now, NULL);
DIR *folder = opendir(".");
while (readdir(folder)) flag++;
```

```cuda
std::vector<float> values(4);
float* data;
cudaMalloc(&data, values.size() * sizeof(float));
```

```js
    const total = items.length;
    const names = items.map((item) => item.name);
    var items = [{ name: 'a' }];
```

```js
var { width = 1, height = 2 } = {}, area = Math.max(width, 2),
    perimeter = function () {
      return 2 * (area + width);
    }, unit = 'cm';
```

```js
const { id = String(1), size } = { size: 2 }, [first = () => 1, second] = [];
const quoted = /['"]/g;
let i = 0, j = 0;
i++;
let x = 5; let y = 10, z = 15; function once() {}
const square = (n) => n * n; const cube = (n) => n ** 3;
const { a = Number(id), b: renamed, ...rest } = {}, { c: { d = Number(first), e } } = { c: {} };
```

```jsx
const Note = () => (<p>Don't</p>);
const a = 1, b = 2;
```

```c
int getline(char line[], int max);

int getline(char s[], int limit) {
  int c, i;
  for (i = 0; i < limit - 1 && (c = getchar()) != EOF && c != '\n'; ++i) s[i] = c;
  s[i] = '\0';
  return i;
}
```

```c
#define DIRSIZ 14
struct dirent {
  ushort inum;
  char name[DIRSIZ];
};
int isFree(struct dirent *entry) { return entry->inum == 0; }
```

```c
typedef enum { false, true } bool;
bool isOdd(int n) { return n % 2 ? true : false; }
```

```c
int atomic_load(int *p) { return *p; }
int isdigit(int c) { return c >= '0' && c <= '9'; }
void swap(int *a, int *b) { int c = atomic_load(a); *a = *b; *b = c; }
```

```c
struct addrinfo {
  int ai_family;
  struct addrinfo *ai_next;
};
int main(void) {
  struct addrinfo hints = {0}, *found;
  return getaddrinfo("localhost", "80", &hints, &found);
}
```

```c
#define NULL 0
#define assert(x) if (!(x)) abort()
void check(int *p) { assert(p != NULL); }
```

```c
ssize_t sendfile(int out, int in, off_t *offset, size_t count);
int stat(const char *path, struct stat *buf);
int lstat(const char *path, struct stat *buf) {
  buf->st_size = path[0];
  return 0;
}
```

```c
enum color { RED, GREEN };

const char *get_name(enum color c) {
  const char *names[] = {"red", "green"};
  return names[c];
}

void show(enum color c) {
  int count __attribute__((unused));
  printf("%s\n", get_name(c));
}
```

```c
double area(double a, double b, double t) {
  return 0.5 *
    a * b * sin(t);
}
```

```ts
const enum Color { Red, Blue }
```

```c
struct sigaction {
  void (*sa_handler)(int);
  sigset_t sa_mask;
  int sa_flags;
};

void install(void (*handler)(int)) {
  struct sigaction action = {0};
  action.sa_handler = handler;
  sigaction(SIGINT, &action, NULL);
}
```

```c
struct stat {
  off_t st_size;
  time_t st_mtime;
};

struct stat info;
if (stat("notes.txt", &info) == -1) perror("stat");
```

```c
typedef struct {
  enum { NUM, END = EOF, PLUS } kind;
  unsigned bits : CHAR_BIT;
} FILE, *FILE_PTR;
int isEnd(FILE_PTR token) { return token->kind == EOF && token->bits < CHAR_BIT; }
```

```cpp
struct Node {
  int distance = INT_MAX;
  Node* children[26];
  Node* next = NULL;
  Node() { for (auto& child : children) child = NULL; }
  int read() const { return next == NULL ? EOF : distance; }
};
Node* root = NULL;
```

```cuda
struct Hit {
  float distance = FLT_MAX;
  int* index = NULL;
};
__device__ bool isMiss(const Hit& hit) { return hit.index == NULL && hit.distance == FLT_MAX; }
```

```c
struct stat;
int stat(const char *path, struct stat *info);
int sleep(int ticks) __attribute__((warn_unused_result));
```

```c
#ifdef _WIN32
#define PATH_MAX MAX_PATH
#endif
char path[PATH_MAX];
```
