__global__ void scale(float* values, int count) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i < count) atomicAdd(&values[i], 2.0f);
  __syncthreads();
}

int main() {
  float* values;
  cudaError_t status = cudaMalloc(&values, 256 * sizeof(float));
  scale<<<1, 256>>>(values, 256);
  cudaFree(values);
  return status;
}
