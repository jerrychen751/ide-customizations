#include <stdio.h>
#include <stdlib.h>

struct node {
  int value;
  struct node *next;
};

int main(void) {
  struct node *head = malloc(sizeof *head);
  if (!head) return 1;
  head->value = 3;
  printf("%d\n", head->value);
  free(head);
  return 0;
}
