__global__ void scale(float* values) {
  values[threadIdx.w] = blockIdy.x;
}

int main() {
  float* values;
  cudaMaloc(&values, 256);
  int size = "s";
  cudaStrem_t stream;
}
