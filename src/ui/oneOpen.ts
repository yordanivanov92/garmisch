/**
 * One thing open over the map at a time: a sheet, a panel or a card. Each is added once; the one about to open says so
 * (opening), and whatever else is open closes first.
 */
export interface Openable { isOpen(): boolean; close(): void }

export interface OneOpen {
  add(o: Openable): void;
  /** o is about to open: closes the others. */
  opening(o: Openable): void;
  /** System Back: closes what is open; false if nothing is. */
  back(): boolean;
}

export function createOneOpen(): OneOpen {
  const all: Openable[] = [];
  return {
    add: (o) => { all.push(o); },
    opening: (o) => { for (const other of all) if (other !== o && other.isOpen()) other.close(); },
    back: () => {
      const open = all.filter((o) => o.isOpen());
      open.at(-1)?.close();
      return open.length > 0;
    },
  };
}
