import { Piece } from "./piece";
import { Util } from "./util";

export enum ORIENTATION {
  TOP,
  BOTTOM,
  LEFT,
  RIGHT
}

export class PieceWrapper {
  nCoords: number[];
  piece: Piece;
  constructor({ nCoords = [], piece = new Piece("", "") }) {
    this.nCoords = nCoords;
    this.piece = piece;
  }
}

export class Matrix {
  state: Array<Array<Piece>>;
  constructor() {
    this.state = [];
    for (var y = 0; y < 8; y++) {
      this.state.push([]);
      for (var x = 0; x < 8; x++) {
        this.state[y].push(new Piece('', ''));
      }
    }
  }
  itterate = (fn: (value: PieceWrapper) => void): void => {
    for (var y = 0; y < 8; y++) {
      for (var x = 0; x < 8; x++) {
        fn({ nCoords: [x, y], piece: this.state[y][x] });
      }
    }
  };
  set = (x: number, y: number, val: Piece) => {
    var clone = Util.CloneObject(val);
    clone.coords = Util.NumericToCoords([x, y]);
    this.state[y][x] = clone;
  };
  get = (coords: string) => {
    var nCoords = Util.CoordsToNumeric(coords);
    var piece = this.state[nCoords[1]][nCoords[0]];
    return piece;
  };
  normalizedGet = (x: number, y: number) => {
    var r = [x, y];
    var z = Util.NumericToNormalizedCoords(r);
    return this.get(z);
  };
  asPerspective = (color: string): Matrix => {
    switch (color) {
      case "white":
        return this.asOrientation(ORIENTATION.TOP);
      case "black":
        return this.asOrientation(ORIENTATION.BOTTOM);
      default:
        throw "unknown color";
    }
  };
  findMany = (predicate: (value: Piece) => boolean): Piece[] => {
    let many: Piece[] = [];
    for (var x = 0; x < 8; x++) {
      for (var y = 0; y < 8; y++) {
        var piece = this.state[y][x];
        if (predicate(piece)) {
          many.push(piece);
        }
      }
    }
    return many;
  };
  findOne = (predicate: (value: Piece) => boolean): Piece => {
    var found: Piece[] = [];
    for (var x = 0; x < 8; x++) {
      for (var y = 0; y < 8; y++) {
        var piece = this.state[y][x];
        if (predicate(piece)) {
          if (found.length > 0) {
            throw "There was more than one Piece matching the condition.";
          }
          found.push(piece);
        }
      }
    }
    if (found.length != 1) {
      throw "There was no Piece matching the condition.";
    }
    return found[0];
  }
  asOrientation = (orientation = ORIENTATION.TOP) => {
    switch (orientation) {
      case ORIENTATION.TOP:
        return this;
      case ORIENTATION.BOTTOM:
        var copy = new Matrix();
        for (var x = 0; x < 8; x++) {
          for (var y = 0; y < 8; y++) {
            copy.set(x, y, this.state[7 - y][7 - x]);
          }
        }
        return copy;
      case ORIENTATION.LEFT:
        var copy = new Matrix();
        for (var x = 0; x < 8; x++) {
          for (var y = 0; y < 8; y++) {
            copy.set(y, x, this.state[y][7 - x]);
          }
        }
        return copy;
      case ORIENTATION.RIGHT:
        var copy = new Matrix();
        for (var y = 7; y > -1; y--) {
          for (var x = 0; x < 8; x++) {
            copy.set(7 - y, 7 - x, this.state[y][7 - x]);
          }
        }
        return copy;
    }
  };
}