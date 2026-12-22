#include <expected>
#include <print>
#include <string>
#include <vector>

std::expected<int, std::string> parse(const std::string& text) {
  if (text.empty()) return std::unexpected("empty 👩‍💻 text");
  return static_cast<int>(text.size());
}

int main() {
  std::vector<int> sizes;
  sizes.push_back(parse("four").value_or(0));
  std::println("{}", sizes.front());
}
