export class MinHeap {
  items = [];

  push(key, cost) {
    const items = this.items;
    let i = items.length;
    while (i) {
      const parent = (i - 1) >>> 1;
      if (items[parent][1] <= cost) break;
      items[i] = items[parent];
      i = parent;
    }
    items[i] = [key, cost];
  }

  pop() {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    const size = items.length;
    if (size) {
      let i = 0;
      while (i * 2 + 1 < size) {
        let child = i * 2 + 1;
        if (child + 1 < size && items[child + 1][1] < items[child][1]) child++;
        if (last[1] <= items[child][1]) break;
        items[i] = items[child];
        i = child;
      }
      items[i] = last;
    }
    return top;
  }
}
