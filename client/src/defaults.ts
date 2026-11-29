import { Subject } from "rxjs";
import { Display } from "./display";

export class PieceData {
  coords: string;
  type: string;
  constructor({ Coords = '', Type = '' }) {
    this.coords = Coords;
    this.type = Type;
  }
}
export class Defaults {
  piece: Subject<PieceData> = new Subject<PieceData>();
  completed: Subject<void> = new Subject<void>();
  constructor() { }
  roll() {
    this.setRow(8, Display.default1, "black");
    this.setRow(7, Display.default2, "black");
    this.setRow(6, Display.default3, "");
    this.setRow(5, Display.default3, "");
    this.setRow(4, Display.default3, "");
    this.setRow(3, Display.default3, "");
    this.setRow(2, Display.default2, "white");
    this.setRow(1, Display.default1, "white");
    this.completed.next();
  }
  blank() {
    this.setRow(8, Display.default3, "");
    this.setRow(7, Display.default3, "");
    this.setRow(6, Display.default3, "");
    this.setRow(5, Display.default3, "");
    this.setRow(4, Display.default3, "");
    this.setRow(3, Display.default3, "");
    this.setRow(2, Display.default3, "");
    this.setRow(1, Display.default3, "");
    this.completed.next();
  }
  setRow(row: number, pieces: Array<string>, color: string) {
    for (var i = 0; i < pieces.length; i++) {
      var piece = pieces[i] + (color == "" ? "" : "-" + color);
      this.piece.next(new PieceData({ Coords: Display.columns[i] + row, Type: piece }));
    }
  }
  bypass() {
    this.completed.next();
  }
}
