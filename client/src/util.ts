import axios, { AxiosResponse } from "axios";
import { Observable } from "rxjs";
import { Board } from "./board";
import { Display } from "./display";

export class Util {
  constructor() { }
  static wrCurrent() {
    var obs: Observable<AxiosResponse<any, any>> = new Observable<AxiosResponse<any, any>>((_obs) => {
      axios.get("./listener.php?op=current").then((resp) => {
        _obs.next(resp);
      });
    });
    return obs;
  }
  static wrReset() {
    var obs: Observable<void> = new Observable<void>((_obs) => {
      axios
        .get("./listener.php?op=reset")
        .then((resp) => {
          //GetBoard(() => { });
        })
        .catch((error) => { })
        .finally(() => {
          _obs.next();
        });
    });
    return obs;
  }
  static wrUpload(board: Board) {
    axios.post("./listener.php?op=upload", board).then((resp) => { });
  }
  static wrMove(fromStageId: string, toStageId: string, to: string,
    type: string, from: string, from2: string, ranks: number): Observable<boolean> {
    var obs: Observable<boolean> = new Observable<boolean>((_obs) => {
      var err: object | null = null;
      var url =
        "./listener.php?op=move" +
        "&fromStageId=" +
        fromStageId +
        "&toStageId=" +
        toStageId +
        "&to=" +
        to +
        "&type=" +
        type +
        "&from=" +
        from +
        "&from2=" +
        from2 +
        "&ranks=" +
        (ranks < 1 ? "" : ranks);
      axios
        .get(url)
        .then((resp) => { })
        .catch((error) => {
          err = error;
        })
        .finally(() => {
          _obs.next(err == null);
        });
    });
    return obs;
  }
  // findMany = (fnConditions:Function) => {
  //   let many = [];
  //   for (var x = 0; x < 8; x++) {
  //     for (var y = 0; y < 8; y++) {
  //       var piece = this.state[y][x];
  //       if (fnConditions(piece)) {
  //         many.push(piece);
  //       }
  //     }
  //   }
  //   return many;
  // };
  static CloneObject(src: any): any {
    // https://stackoverflow.com/a/16025595/6620171
    return Object.assign(Object.create(Object.getPrototypeOf(src)), src);
  }
  static NumericToNormalizedCoords(numeric: Array<number>): string {
    return Display.columns[numeric[0]] + numeric[1];
  }
  static CoordsToNormalizedNumeric(coords: string): Array<number> {
    var x_letter = coords.substr(0, 1);
    var y_int = coords.substr(1, 1);
    var x_int = 0;
    for (var r = 0; r < Display.columns.length; r++) {
      if (Display.columns[r] == x_letter) {
        x_int = r;
        break;
      }
    }
    return [x_int, parseInt(y_int)];
  }
  static CoordsToNumeric(coords: string): Array<number> {
    var x_letter = coords.substr(0, 1);
    var y_int = coords.substr(1, 1);
    return [x_letter.charCodeAt(0) - 97, 8 - parseInt(y_int)];
  }
  static NumericToCoords2(numeric: Array<number>): string {
    return Display.columns[numeric[0]] + (1 + numeric[1]);
  }
  static NumericToCoords(numeric: Array<number>): string {
    return Display.columns[numeric[0]] + (8 - numeric[1]);
  }
  static ParseType(type: string): Array<string> {
    var i = type.indexOf("-");
    if (i < 0) {
      return [type, ""];
    }
    var bt = type.substr(0, i);
    var c = type.substr(i + 1);
    return [bt, c];
  }

  static getRandomInt2(min: number, max: number): number {
    //claims it's unbiased https://stackoverflow.com/a/65440696/6620171
    //rejection rate seems acceptable
    const range = max - min + 1;
    const bytes_needed = Math.ceil(Math.log2(range) / 8);
    const cutoff = Math.floor(256 ** bytes_needed / range) * range;
    const bytes = new Uint8Array(bytes_needed);
    let value;
    do {
      crypto.getRandomValues(bytes);
      value = bytes.reduce((acc, x, n) => acc + x * 256 ** n, 0);
    } while (value >= cutoff);
    return min + (value % range);
  }

  static otherColor(color: string): string {
    if (color == "white") return "black";
    if (color == "black") return "white";
    throw "invalid color sent to otherColor utility function";
  }

  static getRandomInt(min: number, max: number): number {
    min = Math.ceil(min);
    max = Math.floor(max);
    // The maximum is exclusive and the minimum is inclusive
    return Math.floor(Math.random() * (max - min) + min);
  }
  static makeId(length: number): string {
    //https://stackoverflow.com/a/1349426/6620171
    var result = "";
    var characters =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    var charactersLength = characters.length;
    for (var i = 0; i < length; i++) {
      result += characters.charAt(Math.floor(Math.random() * charactersLength));
    }
    return result;
  }
}
